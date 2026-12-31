import { Schema } from 'mongoose';

import type { SyncInterval } from '../../../shared/types';

export const TRACKER_SYNC_MODEL = 'TrackerSync';

/** One repo's sync interval. `repo` is `owner/name` as the file keyed it — a VALUE here, so a dot in it (`acme/web.app`) is no problem for Mongo's field names. */
export interface TrackerSyncDoc {
  repo: string;
  interval: SyncInterval;
}

/**
 * The `trackerSync` collection: one document per repo, unique on `repo` (the import's and `write`'s upserts rely on it). Keys match by exact string, as the file's
 * keys did — `Futin/X` is not `futin/x`. `interval` is validated by the reader (`isSyncInterval`), not by an enum here, so a hand-edited bad value costs only its
 * own repo its setting instead of failing the whole read. One document per repo, so each write touches one repo alone and none can reset another's (#270).
 */
export const trackerSyncSchema = new Schema<TrackerSyncDoc>(
  {
    repo: { type: String, required: true, unique: true },
    interval: { type: String, required: true }
  },
  { collection: 'trackerSync', versionKey: false }
);
