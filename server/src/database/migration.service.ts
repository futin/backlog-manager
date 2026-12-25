import { readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Connection, Model, mongo } from 'mongoose';

import { DatabaseUnavailableError, asUnavailable, isDriverUnavailable } from './database-unavailable.error';
import { MIGRATION_MODEL, UNPLACED_MODEL } from './migration.schemas';
import type { ImportUnplacedDoc, MigrationDoc } from './migration.schemas';
import { MIGRATION_TIMEOUT_MS } from './mongo-url.util';
import type { ParseResult, StoreImporter, StoreName } from './store-importer';

interface StoreState {
  importer: StoreImporter;
  ready: boolean;
  /** Set while a `refuse` store's file is bad: the import-refusal copy `assertReady` throws. Cleared by a success or a later failure. */
  refusal: string | undefined;
  /**
   * Set while the store's last import attempt failed with Mongo still connected (a file that cannot be read, a write the database refused, a load that
   * threw): the 503 copy `assertReady` throws, naming the step that failed but never the raw error or a path. Cleared by a success or a refusal.
   */
  failure: string | undefined;
  /**
   * The one promise every `whenReady` caller of a not-yet-ready store shares, and its resolver; both unset until the first caller asks, and cleared when the
   * store becomes ready. One per store rather than one resolver per call: `GET /api/jira/issue/:key` asks on every request, and a store refused for a bad
   * file stays not-ready for the life of the process, so a per-call resolver grew the list by one closure per issue opened and freed none of them.
   */
  pending: { promise: Promise<void>; resolve: () => void } | undefined;
  /**
   * Tier 1 only: the store's record vanished under a running server and the resend of its memory has not landed yet (`resendLost`). The store stays ready —
   * memory is the truth and keeps serving — so `scheduleRetry` cannot read "failing" from `ready`; this is what it reads instead. Cleared once the resend and
   * its `restored` record have both landed. `failed` is a resend that was tried, and logged: the next failure of the same detection stays quiet. `owed` is one
   * an index build that failed first never let start, so its own first failure is still news.
   */
  resyncPending: false | 'owed' | 'failed';
}

/** First retry delay after a failed pass; doubles per consecutive failure. 2 s is `DbStateService`'s reopen cadence, the other "try again" in this module. */
const RETRY_FIRST_MS = 2_000;
/** The backoff's bound: a fault that never clears costs one file read and one aborted transaction every five minutes, and one warning line each. */
const RETRY_MAX_MS = 300_000;

/** A failed import step, carrying the phrase the 503 may show (`reason`) beside the underlying error the log gets. */
class ImportStepError extends Error {
  constructor(
    readonly reason: string,
    err: unknown
  ) {
    super(err instanceof Error ? err.message : String(err));
  }
}

/** The 503 copy for a store whose import keeps failing while Mongo is up. Starts with the plain copy, so it still reads as an outage to anyone matching it. */
function failureCopy(store: StoreName, reason: string): string {
  return `database unavailable — the ${store} import failed (${reason}) and is retried on its own; the server log has the cause`;
}

/**
 * `createIndexes` options that give each index build `MIGRATION_TIMEOUT_MS`. Mongoose hands the driver only the options of the index itself and drops a
 * `timeoutMS` passed to `createIndexes` without a word, so the limit rides on every index of the list, which is `toCreate`: the schema's own indexes otherwise.
 */
function withIndexLimit(model: Model<any>): mongo.CreateIndexesOptions {
  const toCreate = model.schema.indexes().map(([fields, options]) => [fields, { ...options, timeoutMS: MIGRATION_TIMEOUT_MS }]);
  return { toCreate } as mongo.CreateIndexesOptions;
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
export class MigrationService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Migration');
  private readonly stores = new Map<StoreName, StoreState>();
  private bootstrapped = false;
  private running: Promise<void> | undefined;
  private again = false;
  /** The pending retry pass (I2), at most one; armed at the end of a run that left a failure behind with Mongo still connected. */
  private retryTimer: NodeJS.Timeout | undefined;
  /** Consecutive runs that ended with a failure; the backoff's exponent. Back to 0 by any run that ends clean. */
  private retryAttempt = 0;
  /** The last index build failed: no store records a failure for that, so the retry condition needs it on its own. */
  private indexesFailed = false;
  /**
   * The last read of the import records failed, so which ready store lost its data is not known. No store records that either, and nothing else in the pass
   * need notice: the index build can succeed over an empty database, and a ready store is not imported.
   */
  private detectionFailed = false;
  private destroyed = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(MIGRATION_MODEL) private readonly migrations: Model<MigrationDoc>,
    @InjectModel(UNPLACED_MODEL) private readonly unplaced: Model<ImportUnplacedDoc>
  ) {
    // Listening from construction, not from bootstrap: nothing is lost if the connection lands between the two, and a pass is idempotent anyway.
    this.connection.on('connected', () => void this.run());
  }

  register(importer: StoreImporter): void {
    // A tier-1 store without `resync` would take the tier-2 repair after a lost volume, and the re-import's `load` would overwrite the memory that is the
    // truth with a stale `.migrated-*` copy. Refused here, at boot, rather than discovered the day a volume is lost.
    if (importer.load && !importer.resync) throw new Error(`store '${importer.store}' has load() but no resync()`);
    this.stores.set(importer.store, { importer, ready: false, refusal: undefined, failure: undefined, pending: undefined, resyncPending: false });
    // A store registered after bootstrap (a test module's provider) would otherwise wait for the next reconnect.
    if (this.bootstrapped) void this.run();
  }

  onApplicationBootstrap(): void {
    this.bootstrapped = true;
    // Not awaited: `app.init()` must not wait on a Mongo that may be down. `run` returns at once when not connected.
    void this.run();
  }

  /** Clears the pending retry before Mongoose closes the connection (`onApplicationShutdown`, later), so no pass starts against a closing client. */
  onModuleDestroy(): void {
    this.destroyed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  isReady(store: StoreName): boolean {
    return this.stores.get(store)?.ready === true;
  }

  /**
   * Throws `DatabaseUnavailableError` unless the store is ready; a refusing store's carries the import-refusal copy as its message, and a store whose import
   * failed with Mongo up carries `failureCopy` — without it the board would say Mongo is down while Mongo is healthy, and only the log would know better.
   */
  assertReady(store: StoreName): void {
    const state = this.stores.get(store);
    if (state?.ready) return;
    throw new DatabaseUnavailableError(state?.refusal ?? state?.failure);
  }

  whenReady(store: StoreName): Promise<void> {
    const state = this.stores.get(store);
    if (!state) return Promise.reject(new Error(`no importer registered for store '${store}'`));
    if (state.ready) return Promise.resolve();
    if (!state.pending) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      state.pending = { promise, resolve };
    }
    return state.pending.promise;
  }

  /**
   * Resolves when the run in flight, if any, has ended: every store has then had its try, ready or not. For a caller that waited on ONE store and is about to
   * use others too — `whenReady` resolves in the middle of the pass, with the stores after it still unread. It never waits for a store that is refused or
   * failing, and starts no pass of its own.
   */
  async settled(): Promise<void> {
    await this.running;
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
      this.scheduleRetry();
    })();
    return this.running;
  }

  /**
   * Arms one retry pass after a run that left a failure behind while Mongo is still connected (I2). Without it nothing ever ran again: a pass starts only at
   * bootstrap, on `register` and on a `connected` event, and a connection that stays up produces none — so a transient fault at the one moment the import ran
   * (an `EACCES` fixed later, a `WriteConflict`) left the store answering 503 until a restart.
   *
   * The retry goes through `run()`, so it can never overlap a pass: one in flight absorbs it as `again`, and this method is re-entered when that run ends. It
   * is unref'd (a retry is no reason to keep a process alive) and cleared by `onModuleDestroy`. A connection that is down arms nothing — its `connected` event
   * is the retry — and a refused store arms nothing either: its copy says "fix the file and restart", and re-reading a file a person has not touched would
   * only repeat the warning.
   *
   * The retries are NOT capped. A deterministic fault (a `$`-prefixed key `replaceOne` refuses, a schema the importer rejects) will not heal on its own, but
   * nothing here can tell it from a transient one — both arrive as a `MongoServerError` — and a cap would turn a transient fault that outlasts it back into
   * the restart-only state this exists to end. Each retry re-reads the file, so fixing a deterministic fault heals without a restart too. The delay is what
   * is bounded: it doubles from 2 s to `RETRY_MAX_MS`, so a fault that never clears costs a read and an aborted transaction every five minutes.
   *
   * "Failing" is any store still not ready and not refused — not only one carrying `failure`. An outage error with the connection still up (a primary
   * stepping down, which `isDriverUnavailable` reads as unavailable) leaves no `failure` copy, yet no `connected` event follows it either. A tier-1 store whose
   * resend after a lost volume failed is failing too, though it stays ready (`resyncPending`): its record is still missing, so the retried pass finds it again.
   *
   * Two failures belong to no store, and count on their own: an index build that did not finish (`indexesFailed`) and a read of the import records that did
   * not (`detectionFailed`). With every store ready, a pass that ended in either looks clean by the stores alone, and a wiped database would stay unnoticed
   * until the next `connected` event. Both count whatever the error was, an outage included, because an operation can run out of time on a connection that
   * never drops; one that did drop arms nothing here anyway.
   */
  private scheduleRetry(): void {
    const failing =
      this.indexesFailed ||
      this.detectionFailed ||
      [...this.stores.values()].some((s) => (!s.ready && s.refusal === undefined) || s.resyncPending !== false);
    if (!failing) {
      this.retryAttempt = 0;
      return;
    }
    if (this.destroyed || this.retryTimer || this.connection.readyState !== 1) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.run();
    }, this.retryDelayMs(this.retryAttempt++));
    this.retryTimer.unref();
  }

  /** Overridable seam (as `renameFile`): the delay before retry number `attempt`, counted from 0. */
  protected retryDelayMs(attempt: number): number {
    return Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS);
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
    // Let a pass in flight finish, so it cannot re-record what is deleted below — but never START one: a case that deleted a ready store's row before calling
    // this would have that pass repair the store (`detectLost`) and import its copy once more than the case asked for.
    await this.running;
    state.ready = false;
    state.refusal = undefined;
    state.failure = undefined;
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
    // Detection BEFORE the indexes: building them takes as long as every model of every store takes, and until a lost tier-2 store is closed its repository
    // reads and writes the empty database.
    const lost = await this.detectLost(all);
    // Indexes BEFORE any import, and for EVERY registered store, not only the pending ones: a `connected` event after a restart of Mongo (or a lost volume)
    // is exactly when a ready store's indexes may be missing. The import's upserts rely on the unique keys, and a failed build leaves the stores not ready —
    // the next `connected` retries, or, with Mongo still up, the retry timer (`scheduleRetry`).
    try {
      await this.buildIndexes(all);
      this.indexesFailed = false;
    } catch (err) {
      this.log.warn(`index build failed, stores stay unavailable: ${err instanceof Error ? err.message : String(err)}`);
      const down = this.isOutage(err);
      this.indexesFailed = true;
      // The tier-2 stores the detection just closed are not ready, so they get this copy too and stay closed until a pass gets through.
      for (const state of all) if (!down && !state.ready) state.failure = failureCopy(state.importer.store, 'its indexes could not be built');
      // The tier-1 stores it found keep serving from memory, but their resend never ran: owed, so `scheduleRetry` and the next pass see it.
      for (const state of lost) state.resyncPending ||= 'owed';
      return;
    }
    await this.resendLost(lost);
    // Read after `detectLost`: a tier-2 store it found lost is not ready any more, and imports below like any other.
    const pending = all.filter((s) => !s.ready);
    for (const state of pending) {
      try {
        await this.importOne(state);
      } catch (err) {
        // Mongo going away mid-import (or any other failure) leaves the store not ready; the transaction rolled back, so a retry starts clean. An outage
        // keeps the plain copy (it is the truth, and `connected` retries it); anything else names the step that failed, never the raw error or a path.
        this.log.warn(`${state.importer.store}: import did not finish: ${err instanceof Error ? err.message : String(err)}`);
        state.failure = this.isOutage(err)
          ? undefined
          : failureCopy(state.importer.store, err instanceof ImportStepError ? err.reason : 'the database refused its write');
        // A refusal describes the file as an EARLIER pass read it; this pass got past or around that and failed otherwise (the file now unreadable, Mongo
        // gone). Left set, `assertReady` would keep asking for a file fix that is not the problem, and `scheduleRetry` — which skips a refused store — would
        // never retry the failure it has instead.
        state.refusal = undefined;
      }
    }
  }

  /**
   * A ready store whose `migrations` row is gone lost its data under a running server — the volume was wiped while the server kept running (a `docker compose
   * down -v && up` beside a host server). Only `importOne`'s step 1 ever read the row, and a ready store never reaches it, so before this nothing noticed: every
   * store stayed ready with nothing behind it. Riding the `connected` event a restarted Mongo produces, each such store is found here, while Mongo is up:
   *
   * - Tier 2: the store goes back to not ready at once (the plain 503, `whenReady` waits) and `pass` imports it as on a first boot — no record, no file, so
   *   step 2 imports the copy, unless documents written since the loss are there, which it keeps. A gate read fails closed meanwhile; answering defaults over a
   *   copy that exists is the silent-empty state step 2 refuses at boot.
   * - Tier 1 (`resync`): memory is the truth and keeps serving. Returned, for `resendLost` to re-send once the indexes are there.
   *
   * It runs before the index build because that build is the window (#807): every model of every store, one after another, with each lost tier-2 store still
   * ready. A watchdog sweep then read `enabled: true` off a default, and a Settings save wrote a `rev: 1` document over defaults that step 2 went on to keep
   * INSTEAD of the copy. It can run first because it only reads `migrations`, and a find on a collection the wipe took answers an empty list.
   *
   * A read that fails says nothing about any store, so none is touched: `detectionFailed` makes `scheduleRetry` run the pass again, and that one asks again.
   *
   * A database dropped with no disconnect sends no `connected` and is not seen here; step 2 still protects the next boot from it.
   */
  private async detectLost(all: StoreState[]): Promise<StoreState[]> {
    const ready = all.filter((s) => s.ready);
    if (ready.length === 0) {
      this.detectionFailed = false;
      return [];
    }
    let recorded: Set<string>;
    try {
      recorded = new Set((await this.migrations.find({}, { _id: 1 }).lean()).map((d) => String(d._id)));
      this.detectionFailed = false;
    } catch (err) {
      // Nothing is known about the records, so nothing is repaired in this pass. Nothing below reports it either: a ready store is not imported, and the index
      // build may well succeed. The flag is what brings a second look, for an outage too: it can end with the connection still up, and then no event follows.
      this.detectionFailed = true;
      this.log.warn(`could not read the import records: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    const resend: StoreState[] = [];
    for (const state of ready) {
      const { importer } = state;
      const store = importer.store;
      if (recorded.has(store)) {
        state.resyncPending = false;
        continue;
      }
      // Once per detection: a failed resend retried on the timer is the same detection, and repeating the line every pass would only bury the failure's.
      if (!state.resyncPending) this.log.warn(`${store}: its import record is gone — Mongo lost its data while the server ran; repairing`);
      if (importer.resync) resend.push(state);
      else state.ready = false;
    }
    return resend;
  }

  /**
   * The tier-1 half of the repair: each store `detectLost` returned is re-sent whole, and only THEN recorded `restored` — a crash between the two leaves no
   * record, so the next boot's step 2 finds the re-sent documents and keeps them; the other order would record a store whose documents never landed. A resend
   * that fails records nothing and sets `resyncPending`, which `scheduleRetry` reads; the record is still missing at the next pass, which tries again.
   *
   * After the index build, unlike the detection: this half WRITES, and its upserts rely on the collections and unique keys that build creates.
   */
  private async resendLost(states: StoreState[]): Promise<void> {
    for (const state of states) {
      const { importer } = state;
      const store = importer.store;
      try {
        await importer.resync?.(MIGRATION_TIMEOUT_MS);
        await this.record(store, { status: 'restored', from: null, imported: 0, unplaced: 0 });
        state.resyncPending = false;
      } catch (err) {
        if (state.resyncPending !== 'failed') this.log.warn(`${store}: resend after a lost volume failed: ${err instanceof Error ? err.message : String(err)}`);
        state.resyncPending = 'failed';
      }
    }
  }

  private isOutage(err: unknown): boolean {
    return err instanceof DatabaseUnavailableError || isDriverUnavailable(err) || this.connection.readyState !== 1;
  }

  private async buildIndexes(states: StoreState[]): Promise<void> {
    // The migrations collections first: transactions cannot create a collection on every server version we meet, so each exists before any write.
    await this.migrations.createCollection({ timeoutMS: MIGRATION_TIMEOUT_MS });
    for (const model of [this.unplaced, ...states.flatMap(({ importer }) => importer.models())] as Model<any>[]) {
      await model.createCollection({ timeoutMS: MIGRATION_TIMEOUT_MS });
      await model.createIndexes(withIndexLimit(model));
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
    if (this.missing(file)) {
      // 2. Missing file. A `.migrated-*` beside it means the Mongo volume was lost after an earlier import: never start silently empty while a copy exists.
      const newest = this.newestMigrated(file);
      if (!newest) {
        await this.record(store, { status: 'none', from: null, imported: 0, unplaced: 0 });
        return this.finish(state);
      }
      // "No record" means "the collections are empty" only for a volume lost while the server was STOPPED. Lost while it ran, the store went on taking writes
      // into the empty database (a Settings save is a fresh `rev: 1` document), and importing the older copy now would overwrite them. Any document of the
      // store means "keep what is there": mixing a copy into collections rewritten since, key by key, is that same stale overwrite.
      if (await this.holdsData(importer)) {
        this.log.warn(
          `${store}: no ${file} and no import record, but its collections already hold documents written since — keeping them, not importing ${newest}`
        );
        await this.record(store, { status: 'none', from: null, imported: 0, unplaced: 0 });
        return this.finish(state);
      }
      this.log.warn(`${store}: no ${file} and no import record — importing the newest migrated copy, ${newest}`);
      source = newest;
      renameAfter = false;
    }

    // 3. Bad file. A file that cannot be READ at all (EACCES, EISDIR, an ENOENT race with the `missing` check) is not a bad file: the spec records `bad` only
    // for bytes that do not parse or a version this code does not read. `read` throws, `pass` warns and records nothing, the 503 names the unreadable file's
    // step, and the retry timer re-reads it while Mongo stays up (`scheduleRetry`) — a `connected` event would too, but a healthy connection sends none.
    const parsed = this.read(importer, source);
    if (!parsed.ok) {
      this.log.warn(`${store}: ${source} cannot be imported: ${parsed.reason}`);
      if (importer.badRule === 'empty') {
        await this.record(store, { status: 'bad', from: source, imported: 0, unplaced: 0 });
        return this.finish(state);
      }
      state.refusal = `${source} cannot be imported: ${parsed.reason} — fix the file and restart; nothing was written`;
      state.failure = undefined;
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

  /**
   * Step 2's test: true only when the file is not there — `ENOENT`, nothing else. `existsSync` is false for ANY failed stat, so a directory the server's
   * user cannot search (a bind mount owned by another uid at mode 700) read as "no file": the store recorded `none`, opened empty, and that record meant the
   * real file was never read again, even once the permissions were fixed — and a `refuse` store's next Settings save then wrote over an empty config. Every
   * other stat failure is the step-3 "cannot be read" case: thrown here, recorded nowhere, and retried by the timer until it clears. `ENOTDIR` (a path
   * component that is a file) is deliberately not "missing" either: that is a misconfigured path, and a `none` record would outlive its fix the same way.
   */
  private missing(file: string): boolean {
    try {
      statSync(file);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw new ImportStepError('its file could not be read', `${file} could not be checked, will retry: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Step 2's test, the importer's own answer when it has one (`StoreImporter.holdsData`). An outage throws, as every other step's read does. */
  private async holdsData(importer: StoreImporter): Promise<boolean> {
    if (importer.holdsData) return importer.holdsData();
    for (const model of importer.models()) if ((await model.exists({})) !== null) return true;
    return false;
  }

  private read(importer: StoreImporter, file: string): ParseResult {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      throw new ImportStepError('its file could not be read', `${file} could not be read, will retry: ${err instanceof Error ? err.message : String(err)}`);
    }
    return importer.parse(text);
  }

  /**
   * The newest `.migrated-*` copy beside `file`, or `undefined` when there is none. Only a directory that does not exist means "none": one that exists but
   * cannot be listed (EACCES on a searchable-but-unreadable directory) may hold a copy, and answering "none" there would record the store `none` and open it
   * empty over a lost volume's copy — so it throws step 3's unreadable case, and the retry timer looks again, as `missing` does for the file itself.
   */
  private newestMigrated(file: string): string | undefined {
    const prefix = `${basename(file)}.migrated-`;
    let entries: string[];
    try {
      entries = readdirSync(dirname(file));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ImportStepError(
        'its file could not be read',
        `${dirname(file)} could not be listed, will retry: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    // ISO timestamps sort lexicographically, so the last name is the newest.
    const names = entries.filter((n) => n.startsWith(prefix)).sort();
    return names.length ? join(dirname(file), names[names.length - 1]) : undefined;
  }

  private async writeAndRecord(
    importer: StoreImporter,
    raw: unknown,
    status: 'imported',
    from: string | null
  ): Promise<{ imported: number; unplaced: number }> {
    let counts = { imported: 0, unplaced: 0 };
    // One limit for the whole transaction, retries and commit included; every operation inside takes what is left of it. Typed here because Mongoose declares
    // the option object without `timeoutMS` and hands it to the driver's `withTransaction` whole, which reads it.
    const limit: mongo.TransactionOptions & { timeoutMS: number } = { timeoutMS: MIGRATION_TIMEOUT_MS };
    await this.connection.transaction(
      async (session) => {
        counts = await importer.write(raw, session);
        await this.migrations.replaceOne(
          { _id: importer.store },
          { _id: importer.store, status, at: new Date().toISOString(), from, ...counts },
          { upsert: true, session }
        );
      },
      limit
    );
    return counts;
  }

  private async record(store: StoreName, fields: Pick<MigrationDoc, 'status' | 'from' | 'imported' | 'unplaced'>): Promise<void> {
    await this.migrations.replaceOne({ _id: store }, { _id: store, at: new Date().toISOString(), ...fields }, { upsert: true });
  }

  /** Step 5: load tier 1 into memory, then open the gate. A failed load leaves the store not ready (retried on the next `connected` or the retry timer). */
  private async finish(state: StoreState): Promise<void> {
    try {
      await state.importer.load?.();
    } catch (err) {
      throw this.isOutage(err) ? err : new ImportStepError('its saved data could not be loaded', err);
    }
    state.ready = true;
    state.refusal = undefined;
    state.failure = undefined;
    state.pending?.resolve();
    state.pending = undefined;
  }
}
