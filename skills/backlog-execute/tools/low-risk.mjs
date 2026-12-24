// backlog-execute's low-risk diff classifier. After execute opens a PR with `--low-risk-auto-merge`, it runs `low-risk.mjs --base <base>` in its tree and only
// a verdict of `lowRisk: true` lets it arm GitHub auto-merge. The rules are the spec's "The classifier"
// (docs/superpowers/specs/2026-11-24-execute-low-risk-auto-merge-design.md) and must hold on ANY registered project, so nothing here reuses
// `scripts/ci-scope.mjs`, whose prefixes are this repo's. They are constants, not per-project configuration.
//
// Exit codes: 0 for either verdict (a git failure is a `lowRisk: false` verdict whose reason is git's error, never a crash), 2 for a usage error.
//
// Self-contained by the same rule every skill's tools are: it imports nothing from another skill's `tools/`, from `server/` or from `shared/`. It runs git
// only through `runBounded` and only ever READS the tree (`git fetch` updates a remote-tracking ref, never the working tree or a branch).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: low-risk.mjs --base <base>';

const PATCH_MAX_FILES = 3;
const PATCH_MAX_LINES = 40;

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.rst', '.adoc']);
const DOC_BASENAME = /^(readme|license|changelog|notice|authors|contributing)(\.txt)?$/i;
// Markdown that is behaviour, never docs (still patch-eligible: not on the deny list).
const AGENT_INSTRUCTIONS = /^(claude|agents|gemini)\.md$/i;

// A test file is a test only when it is not a runner config, and not harness: both change how many suites run, not what one of them asserts. Harness has no
// name to match on — this repo's jest setup files are `test/helpers/env.ts` and `act-guard.ts` — so it is whatever source sits under a test dir WITHOUT a test
// name (#806). A suite whose runner goes by directory alone (`__tests__/foo.js`) reads as harness too; that costs it auto-merge above the patch limits, never
// the reverse. Anything under a test dir that is not source — a fixture, a snapshot — is test data and stays a test.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
const TEST_NAME = /\.(test|spec)\.|_test\.|^test_[^/]*\./;
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.php', '.cs', '.swift',
]);
const RUNNER_CONFIG = /^((jest|vitest|playwright)\.config\..*|pytest\.ini|conftest\.py)$/;

// Basenames denied at any depth: manifests, lockfiles, CI and container config.
const DENY_BASENAME = [
  /^(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|poetry\.lock)$/,
  /^requirements.*\.txt$/,
  /^Gemfile/,
  /^composer\./,
  /^\.gitlab-ci\.yml$/,
  /^Dockerfile/,
  /^docker-compose.*\.yml$/,
];
// Matched against any path segment, directory or file.
const DENY_SEGMENT = [/^migrations$/, /^migrate$/, /^\.env/];
// Matched against the first segment only: `docs/skills/x.md` is documentation, `skills/x` is a skill. `backlog` is here because the store holds config as
// well as items — `backlog/verify.json` (the commands every run verifies with) and `backlog/source.json` (where the items live) change how later runs behave.
// Item files never reach this check: `isBookkeeping` removes them first, so whatever is left under `backlog/` is config or store furniture (its README
// included — conservative, and execute never edits it).
const DENY_TOP = new Set(['.github', '.claude', 'skills', 'backlog']);

const REGULAR = new Set(['100644', '100755']);

const verdict = (lowRisk, category, reason, files, lines) => ({ lowRisk, category, reason, files, lines });

function isDenied(file) {
  const segments = file.split('/');
  const base = segments[segments.length - 1];
  return (
    DENY_TOP.has(segments[0]) ||
    DENY_BASENAME.some((re) => re.test(base)) ||
    segments.some((segment) => DENY_SEGMENT.some((re) => re.test(segment)))
  );
}

function isDocs(file) {
  const segments = file.split('/');
  const base = segments[segments.length - 1];
  if (segments[0] === 'agents' && segments.length > 1) return false;
  if (AGENT_INSTRUCTIONS.test(base)) return false;
  return DOC_EXTENSIONS.has(path.extname(base).toLowerCase()) || DOC_BASENAME.test(base);
}

function isTest(file) {
  const segments = file.split('/');
  const base = segments[segments.length - 1];
  if (RUNNER_CONFIG.test(base)) return false;
  if (TEST_NAME.test(base)) return true;
  const inTestDir = segments.slice(0, -1).some((segment) => TEST_DIRS.has(segment));
  return inTestDir && !SOURCE_EXTENSIONS.has(path.extname(base).toLowerCase());
}

// The store's leaf directories, where item files live. Mirrors `LEAF_DIRS` in `skills/backlog/tools/backlog.mjs` — copied, not imported, because a skill's
// tools are self-contained (header comment); a change to one is a change to both.
const ITEM_DIRS = new Set([
  'bugs/open',
  'bugs/done',
  'ideas/open',
  'ideas/done',
  'tasks/open',
  'tasks/done',
  'refactors/open',
  'refactors/done',
  'out-of-scope',
]);

// An item file is `backlog/<leaf dir>/<name>.md`, the name one segment: `backlog.mjs` never writes deeper, so a nested path is not an item.
function isItemFile(file) {
  if (!file.startsWith('backlog/') || !file.endsWith('.md')) return false;
  const rest = file.slice('backlog/'.length);
  const slash = rest.lastIndexOf('/');
  return slash > 0 && ITEM_DIRS.has(rest.slice(0, slash));
}

// Execute's own commit on a files project appends `## Outcome` to its item and renames it `open/` → `done/`: that is the skill's bookkeeping, not the change
// under review, so it is dropped before classifying. Only ITEM FILES are exempt — everything else under `backlog/` is store config (`verify.json`,
// `source.json`) whose edit changes how every later run behaves, and it falls to the deny check (`DENY_TOP`). Both ends of a rename must be item files: an
// item renamed into or out of somewhere else is real work and is judged as a rename (#759).
const isBookkeeping = (entry) => isItemFile(entry.path) && (entry.oldPath === undefined || isItemFile(entry.oldPath));

// Pure. `entries` is `{ status, path, oldPath?, oldMode, newMode, added, deleted }` with `added`/`deleted` null for a binary file. Checks run RULE-major, not
// file-major, in the spec's order, so the reason always names the first failing RULE: binary, status, mode kind, mode change, deny, then the category rules.
export function classify(entries) {
  const list = entries.filter((entry) => !isBookkeeping(entry));
  if (list.length === 0) return verdict(false, null, 'empty diff', 0, 0);
  const files = list.length;
  const lines = list.reduce((sum, entry) => sum + (entry.added ?? 0) + (entry.deleted ?? 0), 0);
  const no = (reason) => verdict(false, null, reason, files, lines);

  // `== null` on purpose: a missing count (undefined) is as unknown as a binary file's null, and every doubt is not-low-risk.
  for (const entry of list) if (entry.added == null || entry.deleted == null) return no(`${entry.path} is binary`);

  for (const entry of list) {
    const { status } = entry;
    if (status === 'M' || status === 'A') continue;
    const from = entry.oldPath ?? entry.path;
    if (status === 'D') return no(`${entry.path} deleted`);
    if (status === 'R') return no(`${from} renamed`);
    if (status === 'C') return no(`${from} copied`);
    if (status === 'T') return no(`${entry.path} changed type`);
    if (status === 'U') return no(`${entry.path} unmerged`);
    return no(`${entry.path}: status ${status}`);
  }

  for (const entry of list) {
    for (const mode of [entry.oldMode, entry.newMode]) {
      if (mode === '160000') return no(`${entry.path} is a submodule`);
      if (mode === '120000') return no(`${entry.path} is a symlink`);
    }
  }
  // An add's `000000` old mode counts as regular; any other disagreement (or an unknown mode) is a mode change.
  for (const entry of list) {
    const oldOk = entry.status === 'A' ? entry.oldMode === '000000' || REGULAR.has(entry.oldMode) : REGULAR.has(entry.oldMode);
    const same = entry.status === 'A' || entry.oldMode === entry.newMode;
    if (!oldOk || !REGULAR.has(entry.newMode) || !same) return no(`${entry.path} mode changed`);
  }

  for (const entry of list) if (isDenied(entry.path)) return no(`${entry.path} is never low-risk`);

  if (list.every((entry) => isDocs(entry.path))) return verdict(true, 'docs', 'documentation only', files, lines);
  if (list.every((entry) => isDocs(entry.path) || isTest(entry.path))) return verdict(true, 'tests', 'tests only', files, lines);

  const added = list.find((entry) => entry.status === 'A');
  if (added) return no(`${added.path} added`);
  if (files > PATCH_MAX_FILES) return no(`${files} files, patch limit ${PATCH_MAX_FILES}`);
  if (lines > PATCH_MAX_LINES) return no(`${lines} lines, patch limit ${PATCH_MAX_LINES}`);
  return verdict(true, 'patch', `small patch: ${files} files, ${lines} lines`, files, lines);
}

// 60 s for a local git, which answers in milliseconds when nothing is wrong (#913). `BM_LOCAL_TIMEOUT_MS` shortens it for the tests, read per call and
// ignored unless it is a positive integer.
const LOCAL_TIMEOUT_MS = 60_000;

export function localTimeoutMs() {
  const raw = Number(process.env.BM_LOCAL_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : LOCAL_TIMEOUT_MS;
}

/**
 * Starts every program this file starts, so none can hang it (#913). `options` are `spawnSync`'s, with a positive `timeout` required: leaving it out is a bug
 * in the caller, so it throws. A call that hit its limit got NO answer, and its status must never be read as "no" — so it throws too, with `timedOut` on the
 * error, unless the caller has a branch for it and asks (`timeoutAsResult`) for the result with `timeoutMessage` on it. One copy per tool file, none
 * importing another skill's; `test/guards/skill-spawn-bound.test.ts` runs each and fails on a call that goes around it.
 */
export function runBounded(cmd, args, { timeoutAsResult = false, ...options } = {}) {
  const { timeout } = options;
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`runBounded: ${cmd} needs a positive timeout in ms, not ${timeout}`);
  const result = spawnSync(cmd, args, { ...options, timeout });
  if (result.error?.code !== 'ETIMEDOUT') return result;
  const timeoutMessage = `${[cmd, ...args].join(' ')} did not finish within ${timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`}`;
  if (timeoutAsResult) return { ...result, timeoutMessage };
  throw Object.assign(new Error(timeoutMessage), { timedOut: true });
}

// Runs git in the cwd; returns { ok, out } or { ok: false, error } carrying git's first stderr line.
function git(args) {
  // A hung fetch (credential prompt, dead remote) must land in the `git:` failure verdict, not hang the skill, and the verdict names the limit.
  const result = runBounded('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: localTimeoutMs(),
    timeoutAsResult: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    const text = result.timeoutMessage ?? ((result.error ? result.error.message : result.stderr) || `exit ${result.status}`);
    return { ok: false, error: text.split('\n').find((line) => line.trim() !== '') ?? `exit ${result.status}` };
  }
  return { ok: true, out: result.stdout };
}

// `git diff --raw -z`: `:<oldmode> <newmode> <oldsha> <newsha> <status>[score]\0<path>\0` and, for R/C, `\0<old>\0<new>\0`.
function parseRaw(text) {
  const parts = text.split('\0');
  const entries = [];
  for (let i = 0; i < parts.length && parts[i] !== ''; ) {
    const [oldMode, newMode, , , statusField] = parts[i].slice(1).split(' ');
    const status = statusField[0];
    if (status === 'R' || status === 'C') {
      entries.push({ status, oldPath: parts[i + 1], path: parts[i + 2], oldMode, newMode });
      i += 3;
    } else {
      entries.push({ status, path: parts[i + 1], oldMode, newMode });
      i += 2;
    }
  }
  return entries;
}

// `git diff --numstat -z`: `<added>\t<deleted>\t<path>\0`, and for a rename `<added>\t<deleted>\t\0<old>\0<new>\0`. `-` marks a binary file. Keyed by new path.
function parseNumstat(text) {
  const parts = text.split('\0');
  const stats = new Map();
  for (let i = 0; i < parts.length && parts[i] !== ''; ) {
    const [added, deleted, file] = parts[i].split('\t');
    const counts = { added: added === '-' ? null : Number(added), deleted: deleted === '-' ? null : Number(deleted) };
    if (file === '') {
      stats.set(parts[i + 2], counts);
      i += 3;
    } else {
      stats.set(file, counts);
      i += 1;
    }
  }
  return stats;
}

function main(argv) {
  const at = argv.indexOf('--base');
  const base = at === -1 ? undefined : argv[at + 1];
  // A value starting with `-` would reach `git fetch` as an option.
  if (!base || base.startsWith('-')) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const fail = (error) => {
    process.stdout.write(`${JSON.stringify(verdict(false, null, `git: ${error}`, 0, 0))}\n`);
    return 0;
  };

  // Against `origin/<base>`, never local `<base>`: the tree was cut from a local base that may be ahead of origin, and those commits ride along in the push.
  const fetched = git(['fetch', 'origin', base]);
  if (!fetched.ok) return fail(fetched.error);
  const mergeBase = git(['merge-base', 'HEAD', `origin/${base}`]);
  if (!mergeBase.ok) return fail(mergeBase.error);
  const from = mergeBase.out.trim();
  const raw = git(['diff', '--raw', '-M', '-z', from, 'HEAD']);
  if (!raw.ok) return fail(raw.error);
  const numstat = git(['diff', '--numstat', '-M', '-z', from, 'HEAD']);
  if (!numstat.ok) return fail(numstat.error);

  const stats = parseNumstat(numstat.out);
  const entries = parseRaw(raw.out).map((entry) => {
    // No numstat row for a raw entry means the two parses disagree: unknown counts (null), never 0, so the verdict cannot fail open.
    const counts = stats.get(entry.path) ?? { added: null, deleted: null };
    return { ...entry, ...counts };
  });
  process.stdout.write(`${JSON.stringify(classify(entries))}\n`);
  return 0;
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// `process.exitCode`, NOT `process.exit()`: writing to a pipe is asynchronous and `process.exit()` never drains it. Nothing here holds a live handle (every
// child is `spawnSync`), so returning from `main` lets the process end on its own.
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
