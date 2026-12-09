import type { ClientSession, Model } from 'mongoose';

export type StoreName = 'jira' | 'jira-links' | 'jira-mentions' | 'dashboards' | 'timezone' | 'tracker-sync' | 'gitlab-sync' | 'watchdog';

export type ParseResult = { ok: true; raw: unknown } | { ok: false; reason: string };

/**
 * What one store hands `MigrationService` so its JSON file can be imported once. The service owns the ORDER (spec "First-boot import", steps 1-5); an importer
 * owns only what is specific to its file.
 */
export interface StoreImporter {
  store: StoreName;
  /** The file's path, resolved per call so a `BM_*_FILE` override set after construction is honoured. */
  file(): string;
  /**
   * What a file that does not parse (or carries a `version` this code does not read) means for this store. `'empty'`: record it `bad`, never retry, start
   * empty — the store's current behaviour, and what stops a file fixed later importing over newer Mongo data. `'refuse'`: record nothing, keep refusing,
   * retry at every boot — the store's file was never replaced today and its writes refuse until it is fixed.
   */
  badRule: 'empty' | 'refuse';
  /** The store's own version / shape check over the file's text. */
  parse(text: string): ParseResult;
  /** Upserts on each document's unique key (so a re-run after a crash is idempotent) and writes `importUnplaced` rows for entries with no usable identity. */
  write(raw: unknown, session: ClientSession): Promise<{ imported: number; unplaced: number }>;
  /** Tier 1 only: fills memory from the collections, after the import is recorded. Until it resolves the store refuses. */
  load?(): Promise<void>;
  /** Tier 1 only: empties that memory — `resetStore` in tests re-imports into a clean slate. */
  clearMemory?(): void;
  /** Every Mongoose model the store owns; the service builds their collections and indexes before any import. */
  models(): Model<any>[];
}
