import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: claiming a stale lock is written three times — `claimStaleLock` in `skills/backlog-tick/tools/tick-state.mjs` (the original) and `claimStale` in
 * `skills/pr-resolve/tools/pr-resolve-lib.mjs` and `skills/backlog-resolve/tools/resolve-lib.mjs` (#251), TWINS copied rather than imported because a skill's
 * tools import nothing from another skill's. Each is the one thing standing between two recoveries of one lock: rename aside, compare the claimed bytes with the bytes that were judged, and give back what was
 * not judged. A copy that drifted would let two sessions both believe they recovered one lock, and nothing but this suite would notice.
 *
 * They differ only in what they are handed — the tick a directory holding `lock`, the other two the lock file's own path — so each case runs all, in a
 * directory of its own under the per-run temp root (`test/helpers/tmp-root.ts`), and compares what each left on disk. The race the restore exists for (a
 * newer lock written between the rename and the link back) cannot be staged from outside a synchronous call, so that case wraps `fs.renameSync` in the child
 * to write the racer's lock the moment the claim's own rename lands. A red case means the copies disagree — change ALL, to the tick's behaviour.
 */
interface Outcome {
  claimed: boolean;
  claimedName: string | null;
  claimedBody: string | null;
  lock: string | null;
  entries: string[];
}

interface Scenario {
  name: string;
  /** What the lock path holds before the claim: absent, a file with these bytes, or a directory (unreadable as a file). */
  before: { kind: 'absent' } | { kind: 'file'; body: string } | { kind: 'dir' };
  judgedRaw: string | null;
  /** Bytes a racing writer puts at the lock path straight after the claim's rename. */
  racer?: string;
}

const SCENARIOS: Scenario[] = [
  { name: 'absent', before: { kind: 'absent' }, judgedRaw: '{"at":"old"}' },
  { name: 'bytes match', before: { kind: 'file', body: '{"at":"old"}' }, judgedRaw: '{"at":"old"}' },
  { name: 'bytes differ', before: { kind: 'file', body: '{"at":"fresh"}' }, judgedRaw: '{"at":"old"}' },
  { name: 'bytes differ, newer lock already back', before: { kind: 'file', body: '{"at":"fresh"}' }, judgedRaw: '{"at":"old"}', racer: '{"at":"newest"}' },
  { name: 'unreadable, judged unreadable', before: { kind: 'dir' }, judgedRaw: null },
  // `null` means "could not be read", never "matches anything": a readable lock found at claim time is a fresh one, and must be given back (#1065).
  { name: 'readable, judged unreadable', before: { kind: 'file', body: '{"at":"fresh"}' }, judgedRaw: null }
];

const BODY = `
  const fs = (await import('node:fs')).default;
  const path = (await import('node:path')).default;
  const rename = fs.renameSync;
  const out = {};
  for (const side of ['tick', 'pr', 'resolve']) {
    const dir = path.join(input.root, side);
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, 'lock');
    if (input.before.kind === 'file') fs.writeFileSync(lock, input.before.body);
    if (input.before.kind === 'dir') fs.mkdirSync(lock);
    if (input.racer !== undefined) {
      fs.renameSync = (from, to) => { rename(from, to); if (from === lock) fs.writeFileSync(lock, input.racer); };
    }
    let claimed;
    try {
      claimed = side === 'tick' ? m.tick.claimStaleLock(dir, input.judgedRaw) : m[side].claimStale(lock, input.judgedRaw);
    } finally {
      fs.renameSync = rename;
    }
    const read = (p) => { try { return fs.statSync(p).isDirectory() ? '<dir>' : fs.readFileSync(p, 'utf8'); } catch { return null; } };
    out[side] = {
      claimed: claimed !== null,
      claimedName: claimed === null ? null : path.relative(dir, claimed).replace(/-\\d+-[0-9a-f]{8}$/, '-<pid>-<hex>'),
      claimedBody: claimed === null ? null : read(claimed),
      lock: read(lock),
      entries: fs.readdirSync(dir).map((e) => e.replace(/-\\d+-[0-9a-f]{8}$/, '-<pid>-<hex>')).sort(),
    };
  }
  return out;`;

function run(s: Scenario): { tick: Outcome; pr: Outcome; resolve: Outcome } {
  const root = mkdtempSync(join(tmpdir(), 'lock-claim-twin-'));
  return runMjs(
    {
      tick: 'skills/backlog-tick/tools/tick-state.mjs',
      pr: 'skills/pr-resolve/tools/pr-resolve-lib.mjs',
      resolve: 'skills/backlog-resolve/tools/resolve-lib.mjs'
    },
    BODY,
    { root, before: s.before, judgedRaw: s.judgedRaw, racer: s.racer }
  );
}

describe('claimStale (pr-resolve, backlog-resolve) twins claimStaleLock (backlog-tick)', () => {
  // The tick's answer, stated by hand so a drift in the ORIGINAL goes red too, not only a disagreement between the copies.
  const EXPECTED: Record<string, Outcome> = {
    absent: { claimed: false, claimedName: null, claimedBody: null, lock: null, entries: [] },
    'bytes match': {
      claimed: true,
      claimedName: 'lock.recover-<pid>-<hex>',
      claimedBody: '{"at":"old"}',
      lock: null,
      entries: ['lock.recover-<pid>-<hex>']
    },
    'bytes differ': { claimed: false, claimedName: null, claimedBody: null, lock: '{"at":"fresh"}', entries: ['lock'] },
    'bytes differ, newer lock already back': { claimed: false, claimedName: null, claimedBody: null, lock: '{"at":"newest"}', entries: ['lock'] },
    'unreadable, judged unreadable': {
      claimed: true,
      claimedName: 'lock.recover-<pid>-<hex>',
      claimedBody: '<dir>',
      lock: null,
      entries: ['lock.recover-<pid>-<hex>']
    },
    'readable, judged unreadable': { claimed: false, claimedName: null, claimedBody: null, lock: '{"at":"fresh"}', entries: ['lock'] }
  };

  it.each(SCENARIOS.map((s) => [s.name, s] as const))('%s', (name, s) => {
    const { tick, pr, resolve } = run(s);
    expect(tick).toEqual(EXPECTED[name]);
    expect(pr).toEqual(tick);
    expect(resolve).toEqual(tick);
  });
});
