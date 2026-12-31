import { homedir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_SYNC_INTERVAL, type SyncInterval } from '../../../shared/types';

/**
 * sync-config.util.ts — the per-repo sync interval's file name and its one pure reader (#17).
 *
 * The intervals live in the `trackerSync` collection (`tracker-sync.repository.ts`); `~/.backlog-manager/settings/tracker-sync.json` is only the first-boot
 * import source. What stays here is that file's path and `intervalFor`, a pure function over the map the repository reads.
 *
 * The setting is this machine's and not the committed marker's: it is how eagerly THIS server asks GitHub, which two machines on one repo may want different.
 *
 * The shape is a MAP keyed by `owner/name`,
 * because the repo is the unit the poller syncs (`connectedRepos` already dedups by repo) and two registered projects on one repo must not be able to
 * disagree. So validation is per ENTRY, not per file: a bad value costs only its own repo its setting (it reads `15s`), never its neighbours. Keys match by
 * exact string — `Futin/X` is not `futin/x` — because `isRepo` accepts either spelling and guessing a case-folding GitHub may or may not apply would be a
 * second opinion about identity this server has no business holding.
 *
 * Keys for repos no longer connected are kept, on read and on write alike: disconnecting a project and reconnecting it later restores its setting, and a
 * hand-edited key nobody here recognises is somebody's intent, not litter.
 */

/** The file, or `BM_TRACKER_SYNC_FILE` when set — `watchdogFile()`'s shape, `env` a parameter for the same reason. */
export function syncConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_TRACKER_SYNC_FILE || join(homedir(), '.backlog-manager', 'settings', 'tracker-sync.json');
}

/** The effective interval for one repo: its entry when the map holds one, `15s` for every other case in spec §4's table (an empty map is every repo at the default). */
export function intervalFor(map: ReadonlyMap<string, SyncInterval>, repo: string): SyncInterval {
  return map.get(repo) ?? DEFAULT_SYNC_INTERVAL;
}
