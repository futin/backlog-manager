// The rules behind `resolve.mjs`: which parked items a run still has, what its records say about each, the lock that keeps one resolve session per project, and
// the progress file the board reads. It imports nothing from another skill's `tools/`, from `server/` or from `shared/`, so every rule it shares with one of
// them is a TWIN whose comment names the original.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// --- where things live --------------------------------------------------------------------------------------------------------------------------------------

// What `makeRunId` in `skills/backlog-orchestrate/tools/orchestrate.mjs` prints. Checked before an id becomes a path.
const RUN_ID = /^run-\d{8}-\d{6}$/;
export const isRunId = (value) => typeof value === 'string' && RUN_ID.test(value);

// Read per call, never cached: the suites and the server's tests point it at a temp dir through the env.
export function resolveHome(env = process.env) {
  return env.BM_RESOLVE_PARKED_HOME || path.join(os.homedir(), '.backlog-manager', 'resolve-parked');
}

export function paths(home, project, runId) {
  const dir = path.join(home, encodeURIComponent(project));
  return { lockFile: path.join(dir, 'lock'), progressFile: path.join(dir, `${runId}.json`) };
}

// Twins of `orchHome` and `projectDir` in `skills/backlog-orchestrate/tools/orchestrate.mjs`, pinned by `test/guards/run-home-twin.test.ts`.
export function orchHome() {
  return process.env.BM_ORCH_HOME || path.join(os.homedir(), '.backlog-manager', 'orchestrator');
}
export function projectDir(root, project) {
  return path.join(root, encodeURIComponent(project));
}

// --- runs ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * This project's runs as `{ run, file }`, newest first. A run is a FILE: two archived files can carry one run id, and then the higher `-<n>` suffix is the
 * newer. `run.json` is newer than an archived file with its start time. A file that does not parse is skipped with one stderr line.
 */
export function readRuns(project) {
  const dir = projectDir(orchHome(), project);
  let archived = [];
  try {
    archived = fs.readdirSync(path.join(dir, 'runs')).filter((name) => name.endsWith('.json'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const runs = [];
  for (const file of [path.join(dir, 'run.json'), ...archived.map((name) => path.join(dir, 'runs', name))]) {
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(run?.queue)) throw new Error('no queue in it');
      runs.push({ run, file });
    } catch (e) {
      if (e.code !== 'ENOENT') process.stderr.write(`skipped ${file}: ${e.message}\n`);
    }
  }
  return runs.sort((a, b) => started(b) - started(a) || suffix(b) - suffix(a));
}

const started = ({ run }) => Date.parse(run.startedAt) || 0;

function suffix({ run, file }) {
  const stem = path.basename(file, '.json');
  if (stem === 'run') return Infinity;
  return stem.startsWith(`${run.runId}-`) ? Number(stem.slice(run.runId.length + 1)) || 1 : 1;
}

/** The newest file that carries this run id, or null. */
export const runById = (runs, runId) => runs.find(({ run }) => run.runId === runId) ?? null;

/** A tracker item's id as every tool here writes it: the bare number, although a run file may hold `#41`. */
export const bareId = (id) => String(id).replace(/^#/, '');
export const rowOf = (run, id) => run.queue.find((item) => bareId(item?.id) === id) ?? null;

const FINISHED = new Set(['merged', 'branched']);

/** The run an item is parked in: the newest one that parked it, or null when a later run finished it. A run that only queued or skipped it says nothing. */
function parkedRun(runs, id) {
  for (const entry of runs) {
    const stage = rowOf(entry.run, id)?.stage;
    if (stage === 'parked') return entry;
    if (FINISHED.has(stage)) return null;
  }
  return null;
}

/**
 * The ids still parked in `entry`, in its queue order. Only issue numbers: a run from before the project moved to GitHub parked `bug-3`, which names no issue, so
 * nothing could ever claim it, open a pull request for it or tell that it is done.
 */
export function parkedIn(runs, entry) {
  return entry.run.queue.map((item) => bareId(item.id)).filter((id) => /^\d+$/.test(id) && parkedRun(runs, id) === entry);
}

/**
 * The run whose records tell an item's story: the newest that recorded a branch for it, else `entry`. A later run often parks an item again only because its old
 * worktree is in the way, and that run knows no branch, no loops and no real reason.
 */
export const sourceOf = (runs, id, entry) => runs.find(({ run }) => rowOf(run, id)?.branch) ?? entry;

// --- what a run says about an item --------------------------------------------------------------------------------------------------------------------------

// `cmdAbort` in `orchestrate.mjs` adds one `parked` entry in fixed words for every parked item it leaves, which says nothing about why it was parked. The suite
// beside this file reads that function and fails when the words change.
export const ABORT_MARK = 'KEPT by abort';

export function reasonOf(run, id) {
  const entry = (Array.isArray(run.attention) ? run.attention : []).findLast(
    (note) => bareId(note?.id) === id && (note.kind === 'parked' || note.kind === 'fix-exhausted') && !String(note.detail).includes(ABORT_MARK)
  );
  return { kind: entry?.kind ?? null, reason: entry?.detail ?? null };
}

/** The branch the run was meant for. In PR mode its `base` is the run's own branch, which nothing but the run's pull request goes into. */
export const targetOf = (run) => run.prTarget || run.base;

// `FIX_LOOP_LIMIT_DEFAULT` in `shared/types.ts`: what a run file without the field was promised.
const FIX_LOOP_LIMIT_DEFAULT = 2;
export const limitOf = (run) => run.fixLoopLimit ?? FIX_LOOP_LIMIT_DEFAULT;

/** Whether the item's checks ended red. Every verification appends rows, so only the last row of each command counts. */
export function verificationRed(item) {
  const last = new Map((item?.verification ?? []).map(({ cmd, ok }) => [cmd, ok]));
  return [...last.values()].includes(false);
}

/** Where a run keeps its side files: `archiveSidecars` in `orchestrate.mjs` moves them into the directory named after the archived FILE, not the run id. */
function sidecarDir(file, name) {
  const dir = path.dirname(file);
  return path.basename(file) === 'run.json' ? path.join(dir, name) : path.join(dir, path.basename(file, '.json'), name);
}

function namesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** The report of an item's last review, `reviews/<id>-<k>.md` with the highest `<k>`, or null. The files beside it are one group's or one check's. */
export function reviewOf({ file }, id) {
  const dir = sidecarDir(file, 'reviews');
  const rounds = namesIn(dir).map((name) => (name.startsWith(`${id}-`) ? Number(/^(\d+)\.md$/.exec(name.slice(id.length + 1))?.[1] ?? 0) : 0));
  const last = Math.max(0, ...rounds);
  return last ? path.join(dir, `${id}-${last}.md`) : null;
}

/** The refused calls that parked an item, as `denials --save` wrote them for its execute session and then for each fix session. */
export function refusalsOf({ file }, id) {
  const logs = sidecarDir(file, 'logs');
  const session = (name) => {
    if (name === `${id}.refused.json`) return 0;
    return name.startsWith(`${id}-fix-`) ? Number(/^(\d+)\.refused\.json$/.exec(name.slice(`${id}-fix-`.length))?.[1] ?? NaN) : NaN;
  };
  const found = [];
  for (const name of namesIn(logs).filter((name) => !Number.isNaN(session(name))).sort((a, b) => session(a) - session(b))) {
    try {
      for (const call of JSON.parse(fs.readFileSync(path.join(logs, name), 'utf8'))) {
        if (call.blocking) found.push({ tool: call.tool_name, input: call.tool_input, message: call.message });
      }
    } catch (e) {
      process.stderr.write(`skipped ${path.join(logs, name)}: ${e.message}\n`);
    }
  }
  return found;
}

// --- the claim ----------------------------------------------------------------------------------------------------------------------------------------------

// Twin of `CLAIM_STALE_MS` in `shared/types.ts`, pinned by `test/guards/claim-window-twin.test.ts`.
export const CLAIM_STALE_MS = 15 * 60 * 1000;

/**
 * Who holds the issue, from `backlog.mjs show`'s `claim` and the item's `holder`. Null for nobody and for a released claim. `fresh` is whether that session still
 * counts: it sent a heartbeat inside the window, or the board itself started it. A board session that waits for an answer sends none, however alive it is, which
 * is why `progressBlock` (`orchestrate.mjs`) does not let that claim age either. `holder` comes from a cached list, so it speaks only for the session it names.
 */
export function claimOf(claim, holder, now) {
  const record = claim?.record;
  if (!record || record.released !== undefined) return null;
  const { session, host = null, heartbeat } = record;
  const ofTheBoard = holder?.dispatched === true && holder.session === session;
  return { session, host, heartbeat, fresh: ofTheBoard || now - Date.parse(heartbeat) < CLAIM_STALE_MS };
}

// --- the lock -----------------------------------------------------------------------------------------------------------------------------------------------

// `pr-resolve`'s lock, copied by hand from `skills/pr-resolve/tools/pr-resolve-lib.mjs`, with one addition: `renewLock`, because a resolve session works for
// hours and asks questions in between, so its lock is measured from the last write and not from the start.
export const LOCK_TTL_MS = 3 * 60 * 60 * 1000;

function readRaw(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The lock as `{ sessionId, at }`, `{}` when it does not parse, or null when there is none. */
export function readLock(lockFile) {
  const raw = readRaw(lockFile);
  return raw === null ? null : parseLock(raw);
}

function parseLock(raw) {
  try {
    const lock = JSON.parse(raw);
    return lock !== null && typeof lock === 'object' && !Array.isArray(lock) ? lock : {};
  } catch {
    return {};
  }
}

// Older than the ttl by its own `at` (by the file's mtime when that does not parse: a crash can leave half a write), or held by exactly the session the caller
// says is dead. A null id never matches, or every lock taken without a session id would be free.
function isStale(lockFile, raw, now, reclaim) {
  const lock = parseLock(raw);
  if (reclaim !== null && lock.sessionId === reclaim) return true;
  const at = typeof lock.at === 'string' ? Date.parse(lock.at) : NaN;
  if (!Number.isNaN(at)) return now - at > LOCK_TTL_MS;
  try {
    return now - fs.statSync(lockFile).mtimeMs > LOCK_TTL_MS;
  } catch {
    return false;
  }
}

const lockText = (sessionId, now) => `${JSON.stringify({ sessionId, at: new Date(now).toISOString() })}\n`;

function wxWrite(lockFile, sessionId, now) {
  try {
    fs.writeFileSync(lockFile, lockText(sessionId, now), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

/** Takes the project's lock; false when another session holds it. A reader that lands inside the write sees half a file, judges it by mtime, and is refused. */
export function takeLock(lockFile, { sessionId, now, reclaim = null }) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (wxWrite(lockFile, sessionId, now)) return true;
  const raw = readRaw(lockFile);
  if (raw === null || !isStale(lockFile, raw, now, reclaim)) return false;
  const claimed = claimStale(lockFile, raw);
  if (claimed === null) return false;
  fs.rmSync(claimed, { force: true });
  // Someone may have taken the freed name between the claim and here: that is a lost race, not an error.
  return wxWrite(lockFile, sessionId, now);
}

// TWIN of `claimStaleLock` in `skills/backlog-tick/tools/tick-state.mjs`, by way of `claimStale` in `pr-resolve-lib.mjs`. A recovery must own only the lock it
// JUDGED stale: it renames the lock aside, compares the claimed bytes with the judged ones, and links back what was not judged.
// `test/guards/lock-claim-twin.test.ts` runs all three over the same cases; a change to one is a change to all.
export function claimStale(lockFile, judgedRaw) {
  const claimed = `${lockFile}.recover-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockFile, claimed);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (readRaw(claimed) === judgedRaw) return claimed;
  try {
    fs.linkSync(claimed, lockFile);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    fs.rmSync(claimed, { force: true });
  }
  return null;
}

/** `null` holds `null`: two calls of one session without an id are still one session. */
export const holdsLock = (lock, sessionId) => lock !== null && (lock.sessionId ?? null) === (sessionId ?? null) && Object.hasOwn(lock, 'sessionId');

/**
 * Stamps this session's lock with the time; false when it no longer holds it. The write goes through the descriptor whose content was judged, so a session that
 * was taken over in between writes into its own old file and never into its successor's. That is found out by the next call, which reads the name again.
 */
export function renewLock(lockFile, sessionId, now) {
  let fd;
  try {
    fd = fs.openSync(lockFile, 'r+');
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
  try {
    if (!holdsLock(parseLock(fs.readFileSync(fd, 'utf8')), sessionId)) return false;
    const text = lockText(sessionId, now);
    fs.writeSync(fd, text, 0);
    fs.ftruncateSync(fd, Buffer.byteLength(text));
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

// --- the progress file --------------------------------------------------------------------------------------------------------------------------------------

export const STATES = ['checking', 'asks', 'working', 'pr-open', 'closed', 'held', 'left'];
/** The states only a live session can be in: `finish` turns each into `left`. */
export const UNFINISHED = ['checking', 'asks', 'working'];

export const newItem = (id, at) => ({ id, state: 'checking', note: null, pr: null, loop: null, loops: null, at });

export function readProgress(file) {
  const raw = readRaw(file);
  return raw === null ? null : JSON.parse(raw);
}

/** Temp file in the same directory and a rename: the server reads this file on every poll and must never see half of it. */
export function writeProgress(file, progress) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify(progress, null, 2)}\n`);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
