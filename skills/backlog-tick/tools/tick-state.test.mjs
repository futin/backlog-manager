// Cases for `tick-state.mjs` — the lock, the per-item outcome record and the content hash. Every case works in its own throwaway directory, so nothing here
// touches a real `~/.backlog-manager/tick`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimStaleLock,
  contentHash,
  dropClaim,
  forgetItem,
  isSkipped,
  lockSnapshot,
  readState,
  recordOutcome,
  releaseLock,
  restoreClaim,
  writeLastDecide,
  writeLock,
} from './tick-state.mjs';

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tick-state-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // a project directory that does not exist yet, as it will not on a first tick
  return path.join(dir, 'project');
}

const AT = '2026-10-22T10:00:00.000Z';
const lock = (id, extra = {}) => ({ host: 'h1', verdict: { kind: 'execute', id }, base: 'abc123', at: AT, ...extra });

test('writeLock is exclusive', (t) => {
  const dir = fixture(t);
  assert.equal(writeLock(dir, lock('bug-1')), true);
  assert.equal(writeLock(dir, lock('bug-2')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'lock'), 'utf8')), lock('bug-1'));
  // no tmp file is left behind by either call
  assert.deepEqual(fs.readdirSync(dir), ['lock']);
});

test('lockSnapshot: free, held inside the ttl, stale past it, stale when unreadable', (t) => {
  const dir = fixture(t);
  const ttl = 60_000;
  const at = Date.parse(AT);
  const bytes = () => fs.readFileSync(path.join(dir, 'lock'), 'utf8');
  assert.deepEqual(lockSnapshot(dir, at, ttl), { state: 'free', raw: null });
  writeLock(dir, lock('bug-1'));
  assert.deepEqual(lockSnapshot(dir, at + ttl - 1, ttl), { state: 'held', lock: lock('bug-1'), raw: bytes() });
  // the boundary itself: held FOR ttlMs, stale from then on
  assert.equal(lockSnapshot(dir, at + ttl, ttl).state, 'stale');
  assert.deepEqual(lockSnapshot(dir, at + ttl + 1, ttl), { state: 'stale', lock: lock('bug-1'), raw: bytes() });
  fs.writeFileSync(path.join(dir, 'lock'), 'not json');
  assert.equal(lockSnapshot(dir, at, ttl).state, 'stale');
  // valid JSON that is not a lock is stale too, never free
  fs.writeFileSync(path.join(dir, 'lock'), '{"host":"h1"}');
  assert.equal(lockSnapshot(dir, at, ttl).state, 'stale');
  fs.writeFileSync(path.join(dir, 'lock'), JSON.stringify(lock('bug-1', { at: 'yesterday' })));
  assert.equal(lockSnapshot(dir, at, ttl).state, 'stale');
  // something is at the lock path and its bytes cannot be read (a directory fails for root too, unlike a permission bit): only a missing file is free
  fs.rmSync(path.join(dir, 'lock'));
  fs.mkdirSync(path.join(dir, 'lock'));
  assert.deepEqual(lockSnapshot(dir, at, ttl), { state: 'stale', lock: {}, raw: null });
});

test('releaseLock only releases its own id', (t) => {
  const dir = fixture(t);
  assert.equal(releaseLock(dir, 'bug-3'), false);
  writeLock(dir, lock('bug-3'));
  assert.equal(releaseLock(dir, 'bug-4'), false);
  assert.ok(fs.existsSync(path.join(dir, 'lock')));
  assert.equal(releaseLock(dir, 'bug-3'), true);
  assert.equal(fs.existsSync(path.join(dir, 'lock')), false);
});

const ITEM = ['---', 'title: A thing', 'created: 2026-10-01', 'updated: 2026-10-02', 'started: 2026-10-03T00:00:00Z', 'phase: groom', 'groomed-at: abc', 'groom-elapsed: 10', 'execute-tokens: 5', '---', '## Plan', 'Do it.', ''].join('\n');

test('bookkeeping keys never move the hash', () => {
  const base = contentHash(ITEM);
  const swap = (from, to) => ITEM.replace(from, to);
  assert.equal(contentHash(swap('updated: 2026-10-02', 'updated: 2027-01-01')), base);
  assert.equal(contentHash(swap('started: 2026-10-03T00:00:00Z', 'started: 2027-01-01T00:00:00Z')), base);
  assert.equal(contentHash(swap('phase: groom', 'phase: execute')), base);
  assert.equal(contentHash(swap('groomed-at: abc', 'groomed-at: def')), base);
  assert.equal(contentHash(swap('groom-elapsed: 10', 'groom-elapsed: 999')), base);
  assert.equal(contentHash(swap('execute-tokens: 5', 'execute-tokens: 6')), base);
  // the lines may also vanish altogether (a stop removes phase: and started:)
  assert.equal(contentHash(ITEM.replace('phase: groom\n', '').replace(/started: .*\n/, '')), base);
  assert.notEqual(contentHash(swap('Do it.', 'Do it!')), base);
  assert.notEqual(contentHash(swap('title: A thing', 'title: A thin')), base);
  assert.notEqual(contentHash(swap('created: 2026-10-01', 'created: 2026-10-09')), base);
  assert.match(base, /^[0-9a-f]{64}$/);
});

test('contentHash: a key that merely ends the same way is not bookkeeping, and no frontmatter hashes the body', () => {
  const base = contentHash(ITEM);
  // `-elapsed` / `-tokens` are suffix rules; a key that only CONTAINS them mid-name still counts
  assert.notEqual(contentHash(ITEM.replace('title: A thing', 'title: A thing\nelapsed-by: x')), base);
  assert.equal(contentHash('## Plan\nDo it.\n'), contentHash('## Plan\nDo it.\n'));
  assert.notEqual(contentHash('## Plan\nDo it.\n'), contentHash('## Plan\nDo it!\n'));
});

// #910: an editor that saves with Windows line endings must not make bookkeeping look like a person's edit, or every failure would un-skip itself.
test('contentHash on a CRLF file: bookkeeping leaves the hash alone, a title moves it', () => {
  const crlf = (text) => text.replace(/\n/g, '\r\n');
  const base = contentHash(crlf(ITEM));
  assert.equal(contentHash(crlf(ITEM.replace('updated: 2026-10-02', 'updated: 2027-01-01'))), base);
  assert.notEqual(contentHash(crlf(ITEM.replace('title: A thing', 'title: A thin'))), base);
});

test('contentHash: the CRLF and LF versions of one file hash the same, and an LF hash is what it always was', () => {
  assert.equal(contentHash(ITEM.replace(/\n/g, '\r\n')), contentHash(ITEM));
  // Spelled out by hand, because a moved LF hash would retry every recorded failure once on every machine.
  const kept = 'title: A thing\ncreated: 2026-10-01\n---\n## Plan\nDo it.\n';
  assert.equal(contentHash(ITEM), createHash('sha256').update(kept).digest('hex'));
});

test('contentHash: a CRLF body with no frontmatter hashes as its exact bytes', () => {
  const body = '## Plan\r\nDo it.\r\n\r\n---\r\nafter a rule\r\n';
  assert.equal(contentHash(body), createHash('sha256').update(body).digest('hex'));
});

// An issue may open with a horizontal rule, which looks like frontmatter and is not. Its CRLF body hashed as its exact bytes before #910, and still must.
test('contentHash of a tracker body never normalises, even when it opens and closes like frontmatter', () => {
  const body = '---\r\nupdated: soon\r\n---\r\n## Plan\r\nDo it.\r\n';
  assert.equal(contentHash(body, { tracker: true }), createHash('sha256').update(body).digest('hex'));
  // an LF body keeps the hash it always had, and a file's text is what it was without the option
  assert.equal(contentHash(ITEM, { tracker: true }), contentHash(ITEM));
  assert.notEqual(contentHash(body), contentHash(body, { tracker: true }));
});

// No closing `---` means there is no frontmatter to leave lines out of: the whole text is hashed, so any edit, a bookkeeping-looking one included, moves it.
test('contentHash of frontmatter that never closes hashes the whole text', () => {
  const open = '---\ntitle: A thing\nupdated: 2026-10-02\n## Plan\nDo it.\n';
  for (const text of [open, open.replace(/\n/g, '\r\n')]) {
    assert.equal(contentHash(text), createHash('sha256').update(text).digest('hex'));
  }
  assert.notEqual(contentHash(open.replace('updated: 2026-10-02', 'updated: 2027-01-01')), contentHash(open));
});

test('recordOutcome keeps the last 50', (t) => {
  const dir = fixture(t);
  for (let n = 1; n <= 55; n++) {
    recordOutcome(dir, `bug-${n}`, { outcome: 'ok', kind: 'groom', reason: `r${n}`, at: `2026-10-22T10:00:${String(n).padStart(2, '0')}.000Z` });
  }
  recordOutcome(dir, 'bug-55', { outcome: 'failed', kind: 'execute', reason: 'again', at: '2026-10-22T11:00:00.000Z', hash: 'h' });
  const { items, recent } = readState(dir);
  assert.equal(recent.length, 50);
  // 56 records written, the oldest kept is the 7th
  assert.equal(recent[0].id, 'bug-7');
  assert.deepEqual(recent[49], { at: '2026-10-22T11:00:00.000Z', id: 'bug-55', kind: 'execute', outcome: 'failed', reason: 'again' });
  assert.equal(Object.keys(items).length, 55);
  assert.deepEqual(items['bug-55'], { outcome: 'failed', kind: 'execute', reason: 'again', at: '2026-10-22T11:00:00.000Z', hash: 'h' });
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('recordOutcome with exactly 55 records keeps the 6th written as the oldest', (t) => {
  const dir = fixture(t);
  for (let n = 1; n <= 55; n++) recordOutcome(dir, `bug-${n}`, { outcome: 'ok', kind: 'groom', reason: 'r', at: AT });
  assert.equal(readState(dir).recent[0].id, 'bug-6');
});

test('forgetItem removes the record, not the history', (t) => {
  const dir = fixture(t);
  assert.equal(forgetItem(dir, 'bug-1'), false);
  recordOutcome(dir, 'bug-1', { outcome: 'failed', kind: 'execute', reason: 'x', at: AT, hash: 'h' });
  assert.equal(forgetItem(dir, 'bug-1'), true);
  const state = readState(dir);
  assert.deepEqual(state.items, {});
  assert.equal(state.recent.length, 1);
});

test('readState: missing file is empty, a malformed one throws and is left untouched', (t) => {
  const dir = fixture(t);
  assert.deepEqual(readState(dir), { items: {}, recent: [] });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => readState(dir), /state\.json/);
  assert.throws(() => recordOutcome(dir, 'bug-1', { outcome: 'ok', kind: 'groom', reason: 'r', at: AT }), /state\.json/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  // well-formed JSON of the wrong shape is malformed too
  fs.writeFileSync(file, '{"items":[],"recent":{}}');
  assert.throws(() => readState(dir), /state\.json/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"items":[],"recent":{}}');
});

// Read as empty, a file that is there but cannot be read would be replaced by the next record's rename, which needs no permission on the file itself.
test('readState: a file that cannot be read throws, and recordOutcome leaves its bytes alone', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores the 0000 mode that makes the read fail');
  const dir = fixture(t);
  recordOutcome(dir, 'bug-1', { outcome: 'failed', kind: 'execute', reason: 'x', at: AT, hash: 'h' });
  const file = path.join(dir, 'state.json');
  const before = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o000);
  assert.throws(() => readState(dir), /state\.json: cannot be read/);
  assert.throws(() => recordOutcome(dir, 'bug-2', { outcome: 'ok', kind: 'groom', reason: 'r', at: AT }), /state\.json: cannot be read/);
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('isSkipped is true for a failed record of the same kind, or a failed groom, whose hash still matches', () => {
  const failed = { outcome: 'failed', kind: 'execute', reason: 'x', at: AT, hash: 'h1' };
  assert.equal(isSkipped(failed, 'h1', 'execute'), true);
  assert.equal(isSkipped(failed, 'h2', 'execute'), false);
  assert.equal(isSkipped({ ...failed, outcome: 'ok' }, 'h1', 'execute'), false);
  assert.equal(isSkipped(undefined, 'h1', 'execute'), false);
  assert.equal(isSkipped({ ...failed, hash: undefined }, 'h1', 'execute'), false);
  // a failed groom blocks execute on the same bytes too (its plan may be one nobody reviewed); a failed execute never blocks a groom
  assert.equal(isSkipped({ ...failed, kind: 'groom' }, 'h1', 'execute'), true);
  assert.equal(isSkipped({ ...failed, kind: 'groom' }, 'h2', 'execute'), false);
  assert.equal(isSkipped(failed, 'h1', 'groom'), false);
  assert.equal(isSkipped({ ...failed, kind: 'groom' }, 'h1', 'groom'), true);
});

// A recovery claims a stale lock by an atomic rename and owns it only when the claimed bytes are the bytes it judged — controller ruling (b) on Task 7.
test('claimStaleLock: a match is claimed, the lock path is emptied, and dropClaim ends it', (t) => {
  const dir = fixture(t);
  writeLock(dir, lock('bug-3'));
  const snap = lockSnapshot(dir, Date.parse(AT) + 10_000, 1000);
  assert.equal(snap.state, 'stale');
  assert.equal(snap.raw, fs.readFileSync(path.join(dir, 'lock'), 'utf8'));
  const claimed = claimStaleLock(dir, snap.raw);
  assert.match(path.basename(claimed), /^lock\.recover-\d+-[0-9a-f]{8}$/);
  assert.equal(fs.existsSync(path.join(dir, 'lock')), false);
  assert.equal(fs.readFileSync(claimed, 'utf8'), snap.raw);
  dropClaim(claimed);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('claimStaleLock: a lock another tick already took is null and creates nothing', (t) => {
  const dir = fixture(t);
  writeLock(dir, lock('bug-3'));
  const snap = lockSnapshot(dir, Date.parse(AT) + 10_000, 1000);
  fs.rmSync(path.join(dir, 'lock'), { force: true });
  assert.equal(claimStaleLock(dir, snap.raw), null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('claimStaleLock: a fresh lock written after the judge is put back, not claimed', (t) => {
  const dir = fixture(t);
  writeLock(dir, lock('bug-3'));
  const snap = lockSnapshot(dir, Date.parse(AT) + 10_000, 1000);
  // another tick recovered it and took a fresh lock of its own in the gap
  fs.rmSync(path.join(dir, 'lock'), { force: true });
  writeLock(dir, lock('bug-4', { at: '2026-10-22T12:00:00.000Z' }));
  const fresh = fs.readFileSync(path.join(dir, 'lock'), 'utf8');
  assert.equal(claimStaleLock(dir, snap.raw), null);
  assert.deepEqual(fs.readdirSync(dir), ['lock']);
  assert.equal(fs.readFileSync(path.join(dir, 'lock'), 'utf8'), fresh);
});

test('claimStaleLock: an unreadable lock is claimed on its own bytes', (t) => {
  const dir = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lock'), 'not json');
  const snap = lockSnapshot(dir, Date.parse(AT), 1000);
  assert.deepEqual(snap, { state: 'stale', lock: {}, raw: 'not json' });
  const claimed = claimStaleLock(dir, snap.raw);
  assert.notEqual(claimed, null);
  dropClaim(claimed);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('restoreClaim: links back when the path is free, leaves a newer lock alone, and never leaves the claimed name', (t) => {
  const dir = fixture(t);
  writeLock(dir, lock('bug-3'));
  const raw = fs.readFileSync(path.join(dir, 'lock'), 'utf8');
  let claimed = claimStaleLock(dir, raw);
  restoreClaim(dir, claimed);
  assert.deepEqual(fs.readdirSync(dir), ['lock']);
  assert.equal(fs.readFileSync(path.join(dir, 'lock'), 'utf8'), raw);
  claimed = claimStaleLock(dir, raw);
  writeLock(dir, lock('bug-9'));
  const newer = fs.readFileSync(path.join(dir, 'lock'), 'utf8');
  restoreClaim(dir, claimed);
  assert.deepEqual(fs.readdirSync(dir), ['lock']);
  assert.equal(fs.readFileSync(path.join(dir, 'lock'), 'utf8'), newer);
});

test('writeLastDecide replaces the whole record, creating the directory, and leaves no tmp file', (t) => {
  const dir = fixture(t);
  const rec = (verdict, planReview) => ({ at: AT, verdict, caps: { openPrs: null, maxPrs: 2, planReview, maxPlans: 3 } });
  writeLastDecide(dir, rec('idle', 3));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'last-decide.json'), 'utf8')), rec('idle', 3));
  writeLastDecide(dir, rec('groom', 1));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'last-decide.json'), 'utf8')), rec('groom', 1));
  assert.deepEqual(fs.readdirSync(dir), ['last-decide.json']);
});

test('writeLastDecide never touches state.json or the lock', (t) => {
  const dir = fixture(t);
  writeLock(dir, lock('bug-1'));
  recordOutcome(dir, 'bug-1', { at: AT, kind: 'execute', outcome: 'ok', hash: 'h', reason: null });
  const state = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const held = fs.readFileSync(path.join(dir, 'lock'), 'utf8');
  writeLastDecide(dir, { at: AT, verdict: 'execute', caps: { openPrs: 0, maxPrs: 2, planReview: 0, maxPlans: 3 } });
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), state);
  assert.equal(fs.readFileSync(path.join(dir, 'lock'), 'utf8'), held);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['last-decide.json', 'lock', 'state.json']);
});
