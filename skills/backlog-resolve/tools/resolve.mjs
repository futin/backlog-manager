#!/usr/bin/env node
// backlog-resolve's CLI: `start` takes the project's lock and opens a run's progress file, `check` reads what is known about every parked item, `ask` and `set`
// record where the session is, `finish` releases the lock. One JSON line on stdout. It is the one writer of `$BM_RESOLVE_PARKED_HOME`, and writes nothing else:
// no git beyond the fetch `carry.mjs` makes, no run file, no item.
//
// Exit 0 ok; 1 git failed (stderr); 2 usage, nothing changed (stderr); 3 the lock or the run cannot be taken, `why` on stdout.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STATES,
  UNFINISHED,
  bareId,
  claimOf,
  holdsLock,
  isRunId,
  limitOf,
  newItem,
  parkedIn,
  paths,
  readLock,
  readProgress,
  readRuns,
  reasonOf,
  refusalsOf,
  renewLock,
  resolveHome,
  reviewOf,
  rowOf,
  runById,
  sourceOf,
  takeLock,
  targetOf,
  verificationRed,
  writeProgress
} from './resolve-lib.mjs';

// Other skills' tools are run as child processes, never imported: each skill's `tools/` stands alone.
const BACKLOG = fileURLToPath(new URL('../../backlog/tools/backlog.mjs', import.meta.url));
const CARRY = fileURLToPath(new URL('../../backlog-execute/tools/carry.mjs', import.meta.url));

const USAGE = `usage: resolve.mjs start --run <runId> [--reclaim <sessionId>]
       resolve.mjs check --run <runId>
       resolve.mjs ask --run <runId> --questions <n> <id...>
       resolve.mjs set <id> --run <runId> --state <${STATES.join('|')}> [--note <text> | --note-file <file>] [--pr <url>] [--loop <k>] [--loops <n>]
       resolve.mjs finish --run <runId>`;

class ResolveError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
const usage = (what) => new ResolveError(`${what}\n${USAGE}`, 2);
const refuse = (why) => new ResolveError(why, 3);

const sessionId = () => process.env.CLAUDE_CODE_SESSION_ID || null;

// Every program this tool starts goes through `runBounded`, which refuses to start one without a limit (#913): a git waiting on a lock or a dead disk held the
// session, and with it the project's lock, for as long as it liked. `BM_SPAWN_TIMEOUT_MS` exists for the tests alone, read per call and ignored unless it is
// a positive integer. A `carry.mjs` call gets five times as long: it is dozens of gits, each of which it bounds itself.
const SPAWN_TIMEOUT_MS = 60_000;
const CARRY_TIMES = 5;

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
    throw new ResolveError(`${[command, ...args].join(' ').slice(0, 200)} did not finish within ${limit}`, 1);
  }
  return result;
}

/** The main checkout, whichever worktree this runs in: git lists it first, and its path is the project's key in the run-state home. */
function mainCheckout() {
  const r = runBounded('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (r.status !== 0) throw new ResolveError(`git worktree list: ${(r.stderr || r.error?.message || '').trim()}`, 1);
  return r.stdout.split('\n')[0].slice('worktree '.length);
}

// --- the run ------------------------------------------------------------------------------------------------------------------------------------------------

const ENDED = new Set(['done', 'failed', 'aborted']);

/** Only `github` passes. A marker that cannot be read is refused like a missing one: nothing here may guess that a project is tracker-backed. */
function isTrackerBacked(project) {
  try {
    return JSON.parse(fs.readFileSync(path.join(project, 'backlog', 'source.json'), 'utf8')).kind === 'github';
  } catch {
    return false;
  }
}

/** The run and its parked items, or the one reason this run cannot be resolved. */
function openRun(project, runId) {
  const runs = readRuns(project);
  const entry = runById(runs, runId);
  if (!entry) throw refuse(`there is no run ${runId} of ${project} on this machine`);
  if (!ENDED.has(entry.run.status)) throw refuse(`${runId} is ${entry.run.status}: only an ended run's parked items can be resolved`);
  if (!isTrackerBacked(project)) throw refuse(`${project} keeps its items in files: only a tracker-backed project's parked items can be resolved`);
  const ids = parkedIn(runs, entry);
  if (!ids.length) throw refuse(`${runId} has no parked item left: a later run finished or parked each of them again`);
  return { runs, entry, ids };
}

// --- commands -----------------------------------------------------------------------------------------------------------------------------------------------

function holder(lock) {
  const who = lock.sessionId ? `session ${lock.sessionId}` : 'a session without an id';
  return `${who} is resolving parked items of this project${lock.at ? `, last write ${lock.at}` : ''}`;
}

function start(project, { run: runId, reclaim = null }) {
  const { entry, ids } = openRun(project, runId);
  const { lockFile, progressFile } = paths(resolveHome(), project, runId);
  const now = Date.now();
  if (!takeLock(lockFile, { sessionId: sessionId(), now, reclaim })) throw refuse(holder(readLock(lockFile) ?? {}));
  const at = new Date(now).toISOString();
  try {
    writeProgress(progressFile, { project, runId, sessionId: sessionId(), startedAt: at, updatedAt: at, questions: 0, items: ids.map((id) => newItem(id, at)) });
  } catch (e) {
    fs.rmSync(lockFile, { force: true });
    throw e;
  }
  return { project, runId, target: targetOf(entry.run), limit: limitOf(entry.run), items: ids };
}

/** Runs another skill's tool in the main checkout and parses its one line. `why` is what it said when it did not answer, or that its time was up. */
function ask(tool, project, args) {
  const timeout = tool === CARRY ? CARRY_TIMES * spawnTimeoutMs() : spawnTimeoutMs();
  let r;
  try {
    // A tracker body is in `show`'s line, and a parked item's commits in `inspect`'s: neither has a useful upper bound.
    r = runBounded(process.execPath, [tool, ...args], { cwd: project, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout });
  } catch (e) {
    if (!(e instanceof ResolveError)) throw e;
    // Named here and not by the runner, whose sentence is cut short and may end before the tool's name on a long path.
    return { ok: false, line: null, why: `${path.basename(tool)} ${args.join(' ')} did not finish within ${timeout / 1000} s` };
  }
  let line = null;
  try {
    line = JSON.parse(r.stdout);
  } catch {
    // Not a line of its own: what it printed on stderr is the answer.
  }
  return { ok: r.status === 0 && line !== null, line, why: (r.stderr || r.error?.message || `exit ${r.status}`).trim() };
}

function carried(project, id, target) {
  const source = ask(CARRY, project, ['source', id, '--base', target]);
  // `inspect` answers a parked tree it cannot read with `{ applied: false, verdict: null, why }`. A git that does not answer at all is told in the same words,
  // so that "nothing is there" and "nobody could look" never read alike.
  const unread = (why) => ({ applied: false, verdict: null, why });
  if (!source.ok) return { branch: null, worktree: null, from: null, diverged: false, leftOut: false, carry: unread(source.why) };
  const { branch, worktree, from, diverged, leftOut } = source.line;
  if (from === null) return { branch, worktree, from, diverged, leftOut, carry: null };
  const inspected = ask(CARRY, project, ['inspect', id, '--from', from, '--base', target]);
  return { branch, worktree, from, diverged, leftOut, carry: inspected.line ?? unread(inspected.why) };
}

function factsOf(project, runs, entry, id) {
  const shown = ask(BACKLOG, project, ['show', id, '--json']);
  if (!shown.ok) process.stderr.write(`${id}: its issue could not be read: ${shown.why}\n`);
  const issue = shown.ok ? shown.line.item : null;
  const source = sourceOf(runs, id, entry);
  const item = rowOf(source.run, id);
  return {
    id,
    title: issue?.title ?? item?.title ?? null,
    issue: issue ? (issue.status === 'open' ? 'open' : 'closed') : 'unknown',
    claim: shown.ok ? claimOf(shown.line.claim, issue.holder, Date.now()) : null,
    inReview: issue ? issue.inReview === true : null,
    sourceRun: source.run.runId,
    ...reasonOf(source.run, id),
    fixLoops: item?.fixLoops ?? 0,
    fixLoopLimit: limitOf(source.run),
    verificationRed: verificationRed(item),
    refusals: refusalsOf(source, id),
    runPull: source.run.prUrl ?? null,
    review: reviewOf(source, id),
    ...carried(project, id, targetOf(entry.run))
  };
}

function check(project, { run: runId }) {
  const { runs, entry, ids } = openRun(project, runId);
  return { items: ids.map((id) => factsOf(project, runs, entry, id)) };
}

/** The progress file of a session that is this one and holds the lock, or a refusal that says who does. */
function mine(project, runId) {
  const { lockFile, progressFile } = paths(resolveHome(), project, runId);
  const lock = readLock(lockFile);
  if (lock !== null && !holdsLock(lock, sessionId())) throw refuse(holder(lock));
  const progress = readProgress(progressFile);
  if (progress === null) throw refuse(`no session was started for ${runId}: run resolve.mjs start first`);
  if (progress.sessionId !== sessionId()) throw refuse(`${runId} was started by ${progress.sessionId ? `session ${progress.sessionId}` : 'a session without an id'}`);
  return { lockFile, progressFile, progress, locked: lock !== null };
}

/** `mine`, for a write: the named items must be in the file, and the lock must still be there to renew. */
function edit(project, runId, ids, change) {
  const { lockFile, progressFile, progress } = mine(project, runId);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const items = ids.map((id) => progress.items.find((item) => item.id === id) ?? null);
  if (items.includes(null)) throw usage(`${ids[items.indexOf(null)]} is not one of ${runId}'s items`);
  const out = change(progress, items, at);
  if (!renewLock(lockFile, sessionId(), now)) throw refuse(`this session no longer holds the lock of ${project}`);
  progress.updatedAt = at;
  writeProgress(progressFile, progress);
  return out;
}

function askAbout(project, { run: runId, questions, ids }) {
  return edit(project, runId, ids, (progress, items, at) => {
    progress.questions = questions;
    for (const item of items) Object.assign(item, { state: 'asks', at });
    return { questions, items: ids };
  });
}

function set(project, { run: runId, ids, state, note = null, pr, loop, loops }) {
  return edit(project, runId, ids, (_progress, [item], at) => {
    // A note says something about the state it came with, so a new state never keeps an old one. The link and the loop belong to the item's work and stay.
    Object.assign(item, { state, note, pr: pr ?? item.pr, loop: loop ?? item.loop, loops: loops ?? item.loops, at });
    if (state === 'pr-open' && !item.pr) throw usage('--state pr-open needs --pr <url>');
    if (item.loop !== null && item.loops !== null && item.loop > item.loops) throw usage(`loop ${item.loop} is past the ${item.loops} this item was given`);
    return item;
  });
}

function finish(project, { run: runId }) {
  const { lockFile, progressFile, progress, locked } = mine(project, runId);
  // A second `finish`: the first one released the lock and wrote the last word on every item.
  if (!locked) return { released: false, left: [] };
  const at = new Date().toISOString();
  const open = progress.items.filter((item) => UNFINISHED.includes(item.state));
  for (const item of open) Object.assign(item, { state: 'left', note: 'not finished', at });
  progress.updatedAt = at;
  writeProgress(progressFile, progress);
  // Checked again right before: a session that was taken over must not remove its successor's lock.
  if (!holdsLock(readLock(lockFile), sessionId())) throw refuse(`this session no longer holds the lock of ${project}`);
  fs.rmSync(lockFile, { force: true });
  return { released: true, left: open.map((item) => item.id) };
}

// --- arguments ----------------------------------------------------------------------------------------------------------------------------------------------

const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/[1-9]\d*$/;

const wholeNumber = (name, value) => {
  if (!/^[1-9]\d{0,3}$/.test(value)) throw usage(`--${name} is a whole number from 1`);
  return Number(value);
};
// The board shows a note in one row.
const oneLine = (text) => text.replace(/\s+/g, ' ').trim() || null;
const READ = {
  run: (value) => {
    if (!isRunId(value)) throw usage(`${JSON.stringify(value)} is not a run id`);
    return value;
  },
  reclaim: (value) => value,
  questions: (value) => wholeNumber('questions', value),
  state: (value) => {
    if (!STATES.includes(value)) throw usage(`${value} is not a state`);
    return value;
  },
  note: oneLine,
  'note-file': (value) => {
    try {
      return oneLine(fs.readFileSync(value, 'utf8'));
    } catch (e) {
      throw usage(`--note-file cannot be read: ${e.message}`);
    }
  },
  pr: (value) => {
    if (!PULL_REQUEST.test(value)) throw usage(`${value} is not a pull request on github.com`);
    return value;
  },
  loop: (value) => wholeNumber('loop', value),
  loops: (value) => wholeNumber('loops', value)
};

const COMMANDS = {
  start: { run: start, needs: ['run'], takes: ['reclaim'], ids: [0, 0] },
  check: { run: check, needs: ['run'], takes: [], ids: [0, 0] },
  ask: { run: askAbout, needs: ['run', 'questions'], takes: [], ids: [1, Infinity] },
  set: { run: set, needs: ['run', 'state'], takes: ['note', 'note-file', 'pr', 'loop', 'loops'], ids: [1, 1] },
  finish: { run: finish, needs: ['run'], takes: [], ids: [0, 0] }
};

function parse([name, ...rest]) {
  if (!Object.hasOwn(COMMANDS, name ?? '')) throw usage(name ? `unknown command ${name}` : 'no command');
  const command = COMMANDS[name];
  const args = { ids: [] };
  for (let i = 0; i < rest.length; i += 1) {
    if (!rest[i].startsWith('--')) {
      args.ids.push(bareId(rest[i]));
      continue;
    }
    const flag = rest[i].slice(2);
    if (![...command.needs, ...command.takes].includes(flag) || Object.hasOwn(args, flag)) throw usage(`unexpected ${rest[i]}`);
    i += 1;
    if (!rest[i]) throw usage(`--${flag} needs a value`);
    args[flag] = READ[flag](rest[i]);
  }
  for (const flag of command.needs) if (!Object.hasOwn(args, flag)) throw usage(`--${flag} is missing`);
  const [least, most] = command.ids;
  if (args.ids.length < least || args.ids.length > most) throw usage(`${name} takes ${most === 0 ? 'no item id' : least === most ? 'one item id' : 'at least one item id'}`);
  if (Object.hasOwn(args, 'note-file')) {
    if (Object.hasOwn(args, 'note')) throw usage('--note and --note-file are one thing said twice');
    args.note = args['note-file'];
  }
  if (args.state === 'left' && !args.note) throw usage('--state left needs a note: an item that stays parked always says why');
  return { command, args };
}

export function main(argv) {
  try {
    const { command, args } = parse(argv);
    process.stdout.write(`${JSON.stringify(command.run(mainCheckout(), args))}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ResolveError)) throw e;
    if (e.code === 3) process.stdout.write(`${JSON.stringify({ why: e.message })}\n`);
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
