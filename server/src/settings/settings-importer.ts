import type { ClientSession, Model } from 'mongoose';

import type { ParseResult, StoreImporter, StoreName } from '../database/store-importer';
import type { SettingsDoc, SettingsId } from './settings.schema';

/**
 * The importer every `settings`-backed store shares: its file's raw value becomes the store's settings document at `rev: 1`, upserted on `_id` so a re-run after
 * a crash is idempotent. A store supplies only what is its own — which file, what a bad file means, and its `parse` — and registers the result with
 * `MigrationService` from its own module's `onModuleInit`.
 */
export function settingsImporter(opts: {
  store: StoreName;
  id: SettingsId;
  file: () => string;
  badRule: 'empty' | 'refuse';
  parse: (text: string) => ParseResult;
  model: Model<SettingsDoc>;
}): StoreImporter {
  const { id, model } = opts;
  return {
    store: opts.store,
    file: opts.file,
    badRule: opts.badRule,
    parse: opts.parse,
    write: async (raw: unknown, session: ClientSession) => {
      await model.replaceOne({ _id: id }, { _id: id, value: raw, rev: 1 }, { upsert: true, session });
      return { imported: 1, unplaced: 0 };
    },
    models: () => [model],
    // `settings` holds one document per store: "the collection is not empty" would be true of every store but the first to import after a lost volume.
    holdsData: async () => (await model.exists({ _id: id })) !== null
  };
}

/** The `parse` of a store whose file must be one JSON object: bytes that do not parse, or a parsed value that is not a plain object, are a bad file. */
export function parseJsonObject(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'does not parse as JSON' };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'is not a JSON object' };
  return { ok: true, raw };
}
