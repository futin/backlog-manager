import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';

import { asUnavailable } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import { recordUnplaced } from '../database/migration.schemas';
import { parseJsonObject } from '../settings/settings-importer';
import { DEFAULT_SYNC_INTERVAL, isSyncInterval, type SyncInterval } from '../../../shared/types';
import { syncConfigFile } from './sync-config.util';
import { TRACKER_SYNC_MODEL } from './tracker-sync.schema';
import type { TrackerSyncDoc } from './tracker-sync.schema';

/**
 * Each repo's sync interval (#17), the `trackerSync` collection instead of `settings/tracker-sync.json`. The file is only the first-boot import source: a
 * file that does not parse OR is not an object is REFUSED rather than recorded empty. The first half is the #270 rule (the old `writeSyncInterval` refused an
 * unparsable file, because replacing it would drop every other repo's setting); the second is NEW and stricter — the old writer replaced a file that parsed to
 * `[]`, `null` or a bare string with one holding only the new key. The refusal also reaches further than a write: `readAll` asserts readiness, so while the
 * store is refused every `syncOffBlock`/`syncOffBlocks` gate (every tracker write path, `GET /api/prs`) answers 503 too, until the file is fixed.
 *
 * Both methods throw `DatabaseUnavailableError` while Mongo or the import is not ready. Which call site degrades (use an empty map, so `intervalFor` answers
 * `15s` and the poller keeps sweeping) and which gates (503) is decided at each site, never here.
 */
@Injectable()
export class TrackerSyncRepository implements OnModuleInit {
  constructor(
    @InjectModel(TRACKER_SYNC_MODEL) private readonly model: Model<TrackerSyncDoc>,
    @InjectConnection() private readonly connection: Connection,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register({
      store: 'tracker-sync',
      file: () => syncConfigFile(),
      badRule: 'refuse',
      parse: parseJsonObject,
      write: (raw, session) => this.importEntries(raw, session),
      models: () => [this.model]
    });
  }

  /**
   * Every stored repo → interval, only the entries whose value is one of the four tokens. Keys for repos no longer connected are kept (disconnecting and
   * reconnecting a project restores its setting). Throws `DatabaseUnavailableError` when the store is not ready.
   */
  async readAll(): Promise<Map<string, SyncInterval>> {
    this.migration.assertReady('tracker-sync');
    const docs = await asUnavailable(() => this.model.find().lean());
    const out = new Map<string, SyncInterval>();
    for (const doc of docs) if (isSyncInterval(doc.interval)) out.set(doc.repo, doc.interval);
    return out;
  }

  /**
   * Sets one repo's interval, an upsert by `repo`. The default is stored like any other value — the file's `writeSyncInterval` wrote `{ [repo]: '15s' }` too, and
   * a later change of the default would otherwise silently move every repo that had been set to it on purpose.
   */
  async write(repo: string, interval: SyncInterval): Promise<void> {
    this.migration.assertReady('tracker-sync');
    await asUnavailable(() => this.model.updateOne({ repo }, { $set: { interval } }, { upsert: true }));
  }

  private async importEntries(raw: unknown, session: ClientSession): Promise<{ imported: number; unplaced: number }> {
    const entries = Object.entries(raw as Record<string, unknown>);
    let imported = 0;
    const unplaced: { entry: unknown; reason: string }[] = [];
    for (const [repo, value] of entries) {
      // `__proto__` is no repo (and `Object.entries` only yields it for a parsed own key); a value that is not one of the four tokens read as the default
      // in the file, so there is nothing to carry over — but it is kept raw rather than dropped.
      if (repo === '__proto__' || !isSyncInterval(value)) {
        unplaced.push({ entry: { [repo]: value }, reason: `not a sync interval (reads as ${DEFAULT_SYNC_INTERVAL})` });
        continue;
      }
      await this.model.updateOne({ repo }, { $set: { interval: value } }, { upsert: true, session });
      imported += 1;
    }
    return { imported, unplaced: await recordUnplaced(this.connection, 'tracker-sync', unplaced, session) };
  }
}
