import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { intervalFor, syncConfigFile } from '../../server/src/tracker/sync-config.util';
import { DEFAULT_SYNC_INTERVAL, SYNC_INTERVALS, isSyncInterval } from '../../shared/types';
import type { SyncInterval } from '../../shared/types';

// The file is only the one-time import's source now (`syncConfigFile`); every read is `intervalFor` over the map the repository hands the caller, so the cases
// below are the pure half. The repository's own behaviour against Mongo is `tracker-sync-store.test.ts`.

let dir: string;
let file: string;
const saved = process.env.BM_TRACKER_SYNC_FILE;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bm-sync-config-'));
  file = join(dir, 'settings', 'tracker-sync.json');
  process.env.BM_TRACKER_SYNC_FILE = file;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.BM_TRACKER_SYNC_FILE;
  else process.env.BM_TRACKER_SYNC_FILE = saved;
});

describe('SYNC_INTERVALS', () => {
  it('is the four tokens, in picker order, with their milliseconds', () => {
    expect(Object.keys(SYNC_INTERVALS)).toEqual(['15s', '1m', '5m', 'off']);
    expect(Object.values(SYNC_INTERVALS)).toEqual([15000, 60000, 300000, null]);
    expect(DEFAULT_SYNC_INTERVAL).toBe('15s');
  });

  it('isSyncInterval accepts exactly the four tokens', () => {
    for (const t of ['15s', '1m', '5m', 'off']) expect(isSyncInterval(t)).toBe(true);
    for (const v of ['15', '1M', 15000, null, undefined, 'toString', '__proto__']) expect(isSyncInterval(v)).toBe(false);
  });
});

describe('syncConfigFile', () => {
  it('honours BM_TRACKER_SYNC_FILE, else lands under ~/.backlog-manager/settings/', () => {
    expect(syncConfigFile()).toBe(file);
    expect(syncConfigFile({})).toMatch(/\.backlog-manager[/\\]settings[/\\]tracker-sync\.json$/);
  });
});

describe('intervalFor', () => {
  it('reads every repo as 15s from an empty map', () => {
    expect(intervalFor(new Map(), 'a/b')).toBe('15s');
  });

  it('answers the stored value for that repo only', () => {
    const map = new Map<string, SyncInterval>([['a/b', 'off']]);
    expect(intervalFor(map, 'a/b')).toBe('off');
    expect(intervalFor(map, 'c/d')).toBe('15s');
  });

  it('keys match by exact string — a wrong-case key is not the repo (Review Focus 5)', () => {
    expect(intervalFor(new Map<string, SyncInterval>([['Futin/Guide-Manager', 'off']]), 'futin/guide-manager')).toBe('15s');
  });

  it('keeps a dotted repo name as an ordinary key', () => {
    expect(intervalFor(new Map<string, SyncInterval>([['acme/web.app', '5m']]), 'acme/web.app')).toBe('5m');
  });
});
