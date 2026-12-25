import type { ClientSession, Model } from 'mongoose';

export type StoreName = 'jira' | 'jira-links' | 'jira-mentions' | 'dashboards' | 'timezone' | 'table-columns' | 'tracker-sync' | 'gitlab-sync' | 'watchdog';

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
  /**
   * Tier 1 only: re-sends the whole of memory to Mongo, resolving once it landed; called when the store's record vanished under a running server. Required
   * beside `load` (`MigrationService.register` refuses a store with one and not the other): without it a tier-1 store whose volume was lost would take the
   * tier-2 repair, and the re-import's `load` would replace the memory that is the truth with a stale `.migrated-*` copy. `timeoutMS` is how long each of its
   * writes may take (`MIGRATION_TIMEOUT_MS`): a whole store in one bulk write is the server's own long work, not a request somebody waits on.
   */
  resync?(timeoutMS: number): Promise<void>;
  /** Tier 1 only: empties that memory — `resetStore` in tests re-imports into a clean slate. */
  clearMemory?(): void;
  /**
   * Whether Mongo already holds any document of THIS store — the import's step 2 asks before it imports a `.migrated-*` copy, and keeps what is there instead.
   * Defaults to "any document in any of `models()`". A store that shares a collection with others (every `settingsImporter` store is one document of
   * `settings`) must answer for its own documents only, or one store's import would make the next one skip its copy.
   */
  holdsData?(): Promise<boolean>;
  /** Every Mongoose model the store owns; the service builds their collections and indexes before any import. */
  models(): Model<any>[];
}
