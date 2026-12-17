import { Schema } from 'mongoose';

export const SETTINGS_MODEL = 'Setting';

/** The settings documents this collection holds, one per id; each store's document is its JSON file's whole value. */
export type SettingsId = 'timezone' | 'table-columns' | 'dashboards' | 'watchdog' | 'gitlab-sync' | 'jira-extra';

export interface SettingsDoc {
  _id: SettingsId;
  /** The store's raw value, exactly the shape its file had — validated by the store's own reader, never by this schema. */
  value: unknown;
  /** Compare-and-set counter: every write is conditional on the `rev` it read, and bumps it. */
  rev: number;
}

/**
 * ONE collection shared by every settings-backed store (`timezone`, `table-columns`, `dashboards`, `watchdog`, `gitlab-sync`, `jira-extra`), owned by `SettingsRepository` in
 * `SettingsModule` and imported by the modules whose stores live in it. `value` is `Mixed` because each store reads its own shape; `minimize: false` because an
 * empty object (`{}`, a valid dashboards or watchdog file) must survive the round trip instead of being dropped by Mongoose's default.
 */
export const settingsSchema = new Schema<SettingsDoc>(
  {
    _id: { type: String, required: true },
    value: { type: Schema.Types.Mixed },
    rev: { type: Number, required: true }
  },
  { collection: 'settings', versionKey: false, minimize: false }
);
