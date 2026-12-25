import { Schema } from 'mongoose';
import type { ClientSession, Connection } from 'mongoose';

import type { StoreName } from './store-importer';

export const MIGRATION_MODEL = 'Migration';
export const UNPLACED_MODEL = 'ImportUnplaced';

export interface MigrationDoc {
  _id: StoreName;
  /** `restored`: a tier-1 store whose record vanished under a running server, re-sent from memory rather than imported from any file. */
  status: 'imported' | 'none' | 'bad' | 'restored';
  at: string;
  from: string | null;
  imported: number;
  unplaced: number;
}

/** One row per store once its import is settled; its presence is what step 1 of the import checks. Timestamps stay ISO strings, like everywhere in Mongo here. */
export const migrationSchema = new Schema<MigrationDoc>(
  {
    _id: { type: String, required: true },
    status: { type: String, enum: ['imported', 'none', 'bad', 'restored'], required: true },
    at: { type: String, required: true },
    from: { type: String, default: null },
    imported: { type: Number, required: true },
    unplaced: { type: Number, required: true }
  },
  { collection: 'migrations', versionKey: false }
);

export interface ImportUnplacedDoc {
  store: StoreName;
  entry: unknown;
  reason: string;
  at: string;
}

/** Entries with no usable identity, kept raw. Nothing reads it back; it exists so an import never drops data. */
export const importUnplacedSchema = new Schema<ImportUnplacedDoc>(
  {
    store: { type: String, required: true, index: true },
    entry: { type: Schema.Types.Mixed },
    reason: { type: String, required: true },
    at: { type: String, required: true }
  },
  { collection: 'importUnplaced', versionKey: false }
);

/** For an importer's `write`: files the entries it could not place, inside the import's own transaction. Returns the count, for the importer's result. */
export async function recordUnplaced(
  connection: Connection,
  store: StoreName,
  rows: { entry: unknown; reason: string }[],
  session: ClientSession
): Promise<number> {
  if (rows.length === 0) return 0;
  const at = new Date().toISOString();
  const model = connection.model<ImportUnplacedDoc>(UNPLACED_MODEL);
  // One at a time, not `insertMany`: the driver refuses a bulk write inside a transaction once the connection has a `timeoutMS` (`MONGO_CONNECT_OPTIONS`).
  for (const r of rows) await model.create([{ store, entry: r.entry, reason: r.reason, at }], { session });
  return rows.length;
}
