import { homedir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_GITLAB_INTERVAL, isSyncInterval, type SyncInterval } from '../../../shared/types';

/**
 * sync-config.util.ts — the GitLab sync interval's file name and parser (#527).
 *
 * Since the Mongo state store the value lives in the `gitlab-sync` settings document (`gitlab-sync.repository.ts`); `~/.backlog-manager/settings/gitlab-sync.json`
 * is only what the first-boot import reads. What stays here is pure: the file's path and the one reading of a raw value.
 *
 * What differs from `server/src/tracker/sync-config.util.ts` is the shape. The tracker's value is a map keyed by `owner/name`, because the repo is the unit its
 * poller syncs; GitLab's poller reads every mapped project in ONE sweep, so its cadence is one value per machine (#527, decision 1) and the document is
 * `{ "interval": "<SyncInterval>" }`. An object rather than a bare string, so a later per-site key has room — and a bare string is therefore NOT read as a
 * value, only as a malformed file. The default is `DEFAULT_GITLAB_INTERVAL` (`1m`), not the tracker's `15s`.
 */

/** The import's file, or `BM_GITLAB_SYNC_FILE` when set and non-empty; `env` a parameter so a test can resolve the default path. */
export function gitlabSyncFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_GITLAB_SYNC_FILE || join(homedir(), '.backlog-manager', 'settings', 'gitlab-sync.json');
}

/**
 * The effective interval of a raw settings value: its `interval` when it holds one of the four tokens, `DEFAULT_GITLAB_INTERVAL` for every other case — no
 * document, a value that is not a plain object (`null`, an array, a bare string), a missing key or a value `isSyncInterval` rejects. Never throws.
 */
export function gitlabIntervalOf(raw: unknown): SyncInterval {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_GITLAB_INTERVAL;
  const value = Object.prototype.hasOwnProperty.call(raw, 'interval') ? (raw as Record<string, unknown>).interval : undefined;
  return isSyncInterval(value) ? value : DEFAULT_GITLAB_INTERVAL;
}
