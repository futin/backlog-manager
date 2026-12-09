import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';

import { DatabaseUnavailableError, asUnavailable } from './database-unavailable.error';
import { MIGRATION_MODEL, UNPLACED_MODEL } from './migration.schemas';
import type { ImportUnplacedDoc, MigrationDoc } from './migration.schemas';
import type { ParseResult, StoreImporter, StoreName } from './store-importer';

interface StoreState {
  importer: StoreImporter;
  ready: boolean;
  /** Set while a `refuse` store's file is bad: the import-refusal copy `assertReady` throws. Cleared the moment an import succeeds. */
  refusal: string | undefined;
  waiters: (() => void)[];
}

/**
 * Imports each store's JSON file into Mongo once, and is the gate every store asks before it reads or writes (spec "First-boot import").
 *
 * A store is READY only after its import is settled (a `migrations` row exists) and, for tier 1, its collections are loaded into memory. Until then
 * `assertReady` throws `DatabaseUnavailableError` — the global filter's 503. A `refuse` store whose file is bad throws the same error carrying the refusal
 * copy, so the body says what to fix instead of `database unavailable`.
 *
 * Runs at bootstrap when already connected, and on EVERY `connected` event after — including the one `DbStateService`'s background reopen produces after a
 * boot against a down Mongo, which is the only way a first failed connection ever recovers. Runs are serialised: a `connected` event during a run asks for
 * one more pass rather than interleaving two.
 */
@Injectable()
export class MigrationService implements OnApplicationBootstrap {
  private readonly log = new Logger('Migration');
  private readonly stores = new Map<StoreName, StoreState>();
  private bootstrapped = false;
  private running: Promise<void> | undefined;
  private again = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(MIGRATION_MODEL) private readonly migrations: Model<MigrationDoc>,
    @InjectModel(UNPLACED_MODEL) private readonly unplaced: Model<ImportUnplacedDoc>
  ) {
    // Listening from construction, not from bootstrap: nothing is lost if the connection lands between the two, and a pass is idempotent anyway.
    this.connection.on('connected', () => void this.run());
  }

  register(importer: StoreImporter): void {
    this.stores.set(importer.store, { importer, ready: false, refusal: undefined, waiters: [] });
    // A store registered after bootstrap (a test module's provider) would otherwise wait for the next reconnect.
    if (this.bootstrapped) void this.run();
  }

  onApplicationBootstrap(): void {
    this.bootstrapped = true;
    // Not awaited: `app.init()` must not wait on a Mongo that may be down. `run` returns at once when not connected.
    void this.run();
  }

  isReady(store: StoreName): boolean {
    return this.stores.get(store)?.ready === true;
  }

  /** Throws `DatabaseUnavailableError` unless the store is ready; a refusing store's carries the import-refusal copy as its message. */
  assertReady(store: StoreName): void {
    const state = this.stores.get(store);
    if (state?.ready) return;
    throw new DatabaseUnavailableError(state?.refusal);
  }

  whenReady(store: StoreName): Promise<void> {
    const state = this.stores.get(store);
    if (!state) return Promise.reject(new Error(`no importer registered for store '${store}'`));
    if (state.ready) return Promise.resolve();
    return new Promise((resolve) => state.waiters.push(resolve));
  }

  /** Runs one pass: indexes first, then each store not yet ready. Resolves when this pass (and any pass it queued) is done; never rejects. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /**
   * Seeding for tests: the SAME write, record and load a real file goes through, with no file. Replaces a suite's old "write `BM_*_FILE` before boot".
   * Requires a connection; the store is ready afterwards.
   */
  async importFromValue(store: StoreName, raw: unknown): Promise<void> {
    const state = this.requireState(store);
    if (this.connection.readyState !== 1) throw new DatabaseUnavailableError();
    await this.buildIndexes([state]);
    const counts = await this.writeAndRecord(state.importer, raw, 'imported', null);
    this.log.debug(`${store}: seeded ${counts.imported} entries`);
    await this.finish(state);
  }

  /** Test seam: forgets a store's import (documents, unplaced rows, record, memory) and runs its import again so it is ready on a clean slate. */
  async reset(store: StoreName): Promise<void> {
    const state = this.requireState(store);
    await this.run(); // let a pass in flight finish, so it cannot re-record what is deleted below
    state.ready = false;
    state.refusal = undefined;
    state.importer.clearMemory?.();
    await asUnavailable(async () => {
      for (const model of state.importer.models()) await model.deleteMany({});
      await this.unplaced.deleteMany({ store });
      await this.migrations.deleteOne({ _id: store });
    });
    await this.run();
  }

  /** Overridable seam: the one place a file is renamed, so a test can make the rename fail after the commit. */
  protected renameFile(from: string, to: string): void {
    renameSync(from, to);
  }

  private requireState(store: StoreName): StoreState {
    const state = this.stores.get(store);
    if (!state) throw new Error(`no importer registered for store '${store}'`);
    return state;
  }

  private async pass(): Promise<void> {
    if (this.connection.readyState !== 1) return;
    const all = [...this.stores.values()];
    const pending = all.filter((s) => !s.ready);
    // Indexes BEFORE any import, and for EVERY registered store, not only the pending ones: a `connected` event after a restart of Mongo (or a lost volume)
    // is exactly when a ready store's indexes may be missing. The import's upserts rely on the unique keys, and a failed build leaves the stores not ready —
    // the next `connected` retries.
    try {
      await this.buildIndexes(all);
    } catch (err) {
      this.log.warn(`index build failed, stores stay unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const state of pending) {
      try {
        await this.importOne(state);
      } catch (err) {
        // Mongo going away mid-import (or any other failure) leaves the store not ready; the transaction rolled back, so a retry starts clean.
        this.log.warn(`${state.importer.store}: import did not finish: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async buildIndexes(states: StoreState[]): Promise<void> {
    // The migrations collections first: transactions cannot create a collection on every server version we meet, so each exists before any write.
    await this.migrations.createCollection();
    await this.unplaced.createCollection();
    await this.unplaced.createIndexes();
    for (const { importer } of states) {
      for (const model of importer.models()) {
        await model.createCollection();
        await model.createIndexes();
      }
    }
  }

  private async importOne(state: StoreState): Promise<void> {
    const { importer } = state;
    const store = importer.store;
    // 1. A recorded store is skipped: its file (if any is left) is never read again.
    if (await this.migrations.exists({ _id: store })) return this.finish(state);

    const file = importer.file();
    let source = file;
    let renameAfter = true;
    if (!existsSync(file)) {
      // 2. Missing file. A `.migrated-*` beside it means the Mongo volume was lost after an earlier import: never start silently empty while a copy exists.
      const newest = this.newestMigrated(file);
      if (!newest) {
        await this.record(store, { status: 'none', from: null, imported: 0, unplaced: 0 });
        return this.finish(state);
      }
      this.log.warn(`${store}: no ${file} and no import record — importing the newest migrated copy, ${newest}`);
      source = newest;
      renameAfter = false;
    }

    // 3. Bad file. A file that cannot be READ at all (EACCES, EISDIR, an ENOENT race with the existence check) is not a bad file: the spec records `bad` only
    // for bytes that do not parse or a version this code does not read. `read` throws, `pass` warns once and records nothing, and the next pass retries.
    const parsed = this.read(importer, source);
    if (!parsed.ok) {
      this.log.warn(`${store}: ${source} cannot be imported: ${parsed.reason}`);
      if (importer.badRule === 'empty') {
        await this.record(store, { status: 'bad', from: source, imported: 0, unplaced: 0 });
        return this.finish(state);
      }
      state.refusal = `${source} cannot be imported: ${parsed.reason} — fix the file and restart; nothing was written`;
      return;
    }

    // 4. Import and record in one transaction; the rename follows the commit, so a crash between them leaves a recorded store whose file is never read again.
    const counts = await this.writeAndRecord(importer, parsed.raw, 'imported', source);
    if (counts.unplaced > 0) this.log.warn(`${store}: ${counts.unplaced} entries had no usable identity and went to importUnplaced`);
    if (renameAfter) {
      const target = `${source}.migrated-${new Date().toISOString().replace(/:/g, '-')}`;
      try {
        this.renameFile(source, target);
      } catch (err) {
        this.log.warn(`${store}: imported, but could not rename ${source}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // 5.
    await this.finish(state);
  }

  private read(importer: StoreImporter, file: string): ParseResult {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`${file} could not be read, will retry: ${err instanceof Error ? err.message : String(err)}`);
    }
    return importer.parse(text);
  }

  private newestMigrated(file: string): string | undefined {
    const prefix = `${basename(file)}.migrated-`;
    try {
      // ISO timestamps sort lexicographically, so the last name is the newest.
      const names = readdirSync(dirname(file)).filter((n) => n.startsWith(prefix)).sort();
      return names.length ? join(dirname(file), names[names.length - 1]) : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeAndRecord(
    importer: StoreImporter,
    raw: unknown,
    status: 'imported',
    from: string | null
  ): Promise<{ imported: number; unplaced: number }> {
    let counts = { imported: 0, unplaced: 0 };
    await this.connection.transaction(async (session) => {
      counts = await importer.write(raw, session);
      await this.migrations.replaceOne(
        { _id: importer.store },
        { _id: importer.store, status, at: new Date().toISOString(), from, ...counts },
        { upsert: true, session }
      );
    });
    return counts;
  }

  private async record(store: StoreName, fields: Pick<MigrationDoc, 'status' | 'from' | 'imported' | 'unplaced'>): Promise<void> {
    await this.migrations.replaceOne({ _id: store }, { _id: store, at: new Date().toISOString(), ...fields }, { upsert: true });
  }

  /** Step 5: load tier 1 into memory, then open the gate. A failed load leaves the store not ready (retried on the next `connected`). */
  private async finish(state: StoreState): Promise<void> {
    await state.importer.load?.();
    state.ready = true;
    state.refusal = undefined;
    for (const resolve of state.waiters.splice(0)) resolve();
  }
}
