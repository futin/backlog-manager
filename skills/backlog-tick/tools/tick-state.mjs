// The only writer under `tickHome()`: one lock, and one record of what the last ticks did to which item.
//
// The same relationship `registry.json` has with `backlog.mjs` and `run.json` has with `orchestrate.mjs`, stated for a fourth directory: nothing else writes
// `<tickHome>/<project-key>/lock`, `state.json` or `last-decide.json`. Every write is a temp file in the SAME directory and a `rename`/`link` — never an in-place write — so a
// crash mid-write leaves the previous bytes, or nothing, and a concurrent reader never sees half a file.
//
// `dir` is the project's own directory (`projectDir(tickHome(), root)`), made by the caller's choice of path and created here on first write.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LOCK_FILE = 'lock';
const STATE_FILE = 'state.json';
const LAST_DECIDE_FILE = 'last-decide.json';

// How much history `state.json` keeps. The per-item records in `items` are the working set; `recent` is what the breaker's streak is derived from and what the
// report and the board show, and an unbounded one would grow for as long as the project lives. It stays well above the largest `haltAfter` (10).
const RECENT_MAX = 50;

// --- atomic write --------------------------------------------------------

// A name unique to this process and call, in the target's own directory: `rename` is atomic only within one filesystem, and a tmp file under `os.tmpdir()` would
// not be on the same one as `~/.backlog-manager`.
function tmpPath(file) {
  return `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tmpPath(file);
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// --- the lock ------------------------------------------------------------

// What `decide` took the lock for. `base` is the resolved `<base>` commit `decide` READ the item at, so `record` and a recovery hash the same blob `decide`
// compared against — an item file edited between the two cannot make a failure look like one on the new text.
//
//   type Lock = { host: string, verdict: { kind: 'execute' | 'groom', id: string }, base: string, at: string /* ISO */ }

// Free, held or stale, as of `now` (ms since epoch). A lock is `held` for `ttlMs` after its `at` and `stale` from then on. A file that cannot be read, is not JSON,
// is not an object, or has no parseable `at` is `stale` — NEVER free: a lock somebody (or a crash) left is evidence a tick was mid-flight, and reading it as free
// would start a second tick on top of it. `lock` carries whatever fields did parse (`{}` when none did), so the caller can still name the host and verdict.
//
// `raw` is the exact bytes it judged, or `null` when there was no file or it could not be read — what `claimStaleLock` needs: a recovery must compare what it
// claims against what was JUDGED stale, and a second read would open the very gap the claim exists to close. One reader for both answers, so the state and the
// bytes can never come from two reads of one file.
export function lockSnapshot(dir, now, ttlMs) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { state: 'free', raw: null };
    return { state: 'stale', lock: {}, raw: null };
  }
  let lock;
  try {
    lock = JSON.parse(raw);
  } catch {
    return { state: 'stale', lock: {}, raw };
  }
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) return { state: 'stale', lock: {}, raw };
  const at = typeof lock.at === 'string' ? Date.parse(lock.at) : Number.NaN;
  if (Number.isNaN(at)) return { state: 'stale', lock, raw };
  return now - at < ttlMs ? { state: 'held', lock, raw } : { state: 'stale', lock, raw };
}

// Exclusive create: `true` when this call made the lock, `false` when one was already there. The content is written to a tmp file first and then LINKED into place
// rather than opened with `wx` and written — both are exclusive (`link` fails `EEXIST` if the name exists), but `wx` creates the name before its bytes, and a
// second tick reading in that gap would find an empty, unparseable file, read it as stale, and remove it. A link makes the name and its whole content appear at once.
export function writeLock(dir, lock) {
  const file = path.join(dir, LOCK_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = tmpPath(file);
  try {
    fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n');
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
    return true;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Removes the lock only when it is THIS verdict's — `verdict.id === id`. A tick that outlived its ttl and finds another tick's lock in place must not delete it.
// `false` when the lock is absent, unreadable, or someone else's.
export function releaseLock(dir, id) {
  const file = path.join(dir, LOCK_FILE);
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (lock === null || typeof lock !== 'object' || lock.verdict?.id !== id) return false;
  fs.rmSync(file, { force: true });
  return true;
}

// --- claiming a stale lock -----------------------------------------------

// Recovery takes a stale lock by CLAIMING it, never by a blind remove-then-act. Two ticks can both judge one lock stale; a third can write a fresh lock in the
// gap between a judge and a remove. a blind remove there would delete the fresh one and let two ticks run. So the stale file is moved aside with ONE atomic
// `rename` to a name only this process uses — exactly one claimant can win a rename of one name — and then its bytes are compared with the bytes that were
// judged (`lockSnapshot`'s `raw`):
//
//   - the rename finds no file (`ENOENT`) → another tick already took it: `null`, and the caller answers `busy`;
//   - the bytes differ → a fresh lock was written after the judge, and this claim took it by mistake: it is linked back to the lock path (a `link`, so the
//     name reappears whole, and `EEXIST` means yet another lock is there now, which is left alone), the claimed name is removed, and `null`;
//   - the bytes match → the path that names it is returned, the lock path is already empty, and the caller owns the recovery. `dropClaim` deletes the claimed
//     file once the recovery is recorded, and `restoreClaim` puts it back if the recovery could not be.
//
// `judgedRaw` is `null` for a lock that could not be read when judged; it matches a claimed file that cannot be read either, since both mean "unreadable".
//
// TWIN: `claimStale` in `skills/pr-resolve/tools/pr-resolve-lib.mjs` copies this rule for pr-resolve's per-PR locks, handed the lock file's path rather
// than its directory. `test/guards/lock-claim-twin.test.ts` runs both over the same cases (#657); this copy is the original, and a change to one is a change
// to both.
export function claimStaleLock(dir, judgedRaw) {
  const file = path.join(dir, LOCK_FILE);
  const claimed = `${file}.recover-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(file, claimed);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  let raw = null;
  try {
    raw = fs.readFileSync(claimed, 'utf8');
  } catch {
    raw = null;
  }
  if (raw === judgedRaw) return claimed;
  restoreClaim(dir, claimed);
  return null;
}

// Puts a claimed lock back at the lock path, unless something is already there (`EEXIST`: a newer lock wins), and removes the claimed name either way.
export function restoreClaim(dir, claimed) {
  try {
    fs.linkSync(claimed, path.join(dir, LOCK_FILE));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

// The end of a recovery: the claimed file is deleted. Absent is fine.
export function dropClaim(claimed) {
  fs.rmSync(claimed, { force: true });
}

// --- the outcome record --------------------------------------------------

//   type ItemRecord = { outcome: 'ok' | 'failed' | 'released', kind: 'execute' | 'groom', reason: string, at: string, hash?: string }
//   type RecentEntry = { at, id, kind, outcome, reason }
//
// `hash` rides on `failed` only: it is the `contentHash` of the item as `decide` read it, and a failed item is skipped until that hash moves — a person editing
// the item is the signal that trying again is not the same attempt.

// Missing file → empty. A file that exists and cannot be read as a state object THROWS, and nothing replaces it: the `jira.json` rule, a file that cannot be read
// is never overwritten, because the next write would silently discard every failure record in it and a tick would retry items it had been told to leave alone.
export function readState(dir) {
  const file = path.join(dir, STATE_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { items: {}, recent: [] };
    throw new Error(`${file}: cannot be read (${e.message})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${file}: not valid JSON (${e.message}) — left untouched; fix or remove it by hand`);
  }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(parsed) || !isObject(parsed.items) || !Array.isArray(parsed.recent)) {
    throw new Error(`${file}: expected { "items": {…}, "recent": […] } — left untouched; fix or remove it by hand`);
  }
  return { items: parsed.items, recent: parsed.recent };
}

function writeState(dir, state) {
  writeAtomic(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2) + '\n');
}

// Sets `items[id]`, appends one entry to `recent` and keeps the last 50. Read-modify-write, safe because the tick lock serialises ticks on one project and a
// malformed file throws before anything is written.
export function recordOutcome(dir, id, rec) {
  const state = readState(dir);
  state.items[id] = rec;
  state.recent.push({ at: rec.at, id, kind: rec.kind, outcome: rec.outcome, reason: rec.reason });
  if (state.recent.length > RECENT_MAX) state.recent = state.recent.slice(-RECENT_MAX);
  writeState(dir, state);
}

// Drops an item's record, leaving `recent` (history, not state). `false` when there was nothing to drop, and then nothing is written.
export function forgetItem(dir, id) {
  const state = readState(dir);
  if (!Object.hasOwn(state.items, id)) return false;
  delete state.items[id];
  writeState(dir, state);
  return true;
}

// --- the last decide's caps ----------------------------------------------

// What the last counting `decide` saw: `{ at, verdict, caps: { openPrs, maxPrs, planReview, maxPlans } }`. A display record for the board (`GET /api/ticks`),
// because `--max-plans` is a dashboard job flag only `decide` ever sees — so without it the board could count the plans awaiting review but never say what
// the cap is. A file of its own and not a `state.json` key: `decide` writes it on paths that hold no lock (a final `idle`), and a read-modify-write of the
// file `record` writes under the lock would race it. A whole-file replace needs no read, so two writers can only ever leave one whole record or the other.
// Nothing in `tick.mjs` reads it back: no verdict may depend on a display record.
export function writeLastDecide(dir, rec) {
  writeAtomic(path.join(dir, LAST_DECIDE_FILE), JSON.stringify(rec, null, 2) + '\n');
}

// --- the content hash ----------------------------------------------------

// Frontmatter keys that change when a tool or a session works on an item, not when a person does: `updated:` (stamped by every start and stop), `started:` and
// `phase:` (the lifecycle keys), `groomed-at:` (re-stamped by a groom `stop`), and the billing counters `*-elapsed` / `*-tokens`. A failed item's hash must survive
// the failed attempt's own bookkeeping, or every failure would un-skip itself the moment `stop` billed it.
const BOOKKEEPING = new Set(['updated', 'started', 'phase', 'groomed-at']);

function isBookkeeping(line) {
  const sep = line.indexOf(':');
  if (sep === -1) return false;
  const key = line.slice(0, sep).trim();
  return BOOKKEEPING.has(key) || key.endsWith('-elapsed') || key.endsWith('-tokens');
}

// sha256 hex over the body plus every frontmatter line whose key is not bookkeeping. Whole LINES are hashed as written, so a change to `title:` or `created:` moves
// the hash; a line the splitter would skip (no colon) is kept. Text with no frontmatter — a tracker item's body — hashes as the body alone, and so does a
// frontmatter with no closing `---` (the whole text), the direction that moves the hash on any edit.
//
// A FILE that opens with frontmatter is hashed with `\r\n` as `\n` (#910): otherwise a CRLF file has no bookkeeping lines to leave out, and a failed item un-skips
// itself. A file that does not is hashed as its exact bytes. It is one of the readers `test/guards/item-reader-twin.test.ts` lists.
//
// `tracker: true` says the text is an issue body, and nothing in it is normalised: an issue edited in GitHub's web form has a CRLF body, and moving its hash
// would retry every failure already recorded, here and on every other machine. The caller has to say so, because the text cannot: a body that opens with a
// horizontal rule and has another further down looks exactly like a file with frontmatter.
export function contentHash(text, { tracker = false } = {}) {
  const hash = crypto.createHash('sha256');
  const lines = (tracker ? text : text.replace(/\r\n/g, '\n')).split('\n');
  const close = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (close === -1) return hash.update(text).digest('hex');
  const kept = lines.slice(1, close).filter((l) => !isBookkeeping(l));
  // A separator no frontmatter line can contain (lines never hold a newline), so moving a line from frontmatter into the body cannot collide.
  return hash.update(kept.join('\n') + '\n---\n' + lines.slice(close + 1).join('\n')).digest('hex');
}

// A failed item is skipped only while its content still hashes to what it failed on. `ok` is never skipped (the item has left the queue by then and a re-appearance
// is a new situation), and a `failed` record with no hash cannot prove the text is unchanged, so it does not skip.
//
// And only for the KIND of work that failed (`kind`, the candidate's: `execute` or `groom`) — with one exception: a failed GROOM blocks execute too. A failure
// is a judgement about one unit on those bytes, so a failed execute never keeps a later groom of the same item away. But a groom judged `failed` is most often
// a plan that read back without the `plan-review` mark, and that plan is one nobody has reviewed: letting the next tick execute it is exactly what the mark
// exists to stop. A person who has reviewed it runs `tick.mjs forget '<id>'` (on a tracker, approving by removing the label does not move the body, so nothing
// else would clear it). The record holds one entry per item, so the newest outcome of either kind is the one consulted.
export function isSkipped(rec, currentHash, kind) {
  return rec !== undefined && rec.outcome === 'failed' && (rec.kind === kind || rec.kind === 'groom') && rec.hash !== undefined && rec.hash === currentHash;
}
