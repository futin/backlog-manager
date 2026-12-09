import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { MigrationService } from '../database/migration.service';
import { parseJsonObject, settingsImporter } from '../settings/settings-importer';
import { SettingsRepository } from '../settings/settings.repository';
import { DEFAULT_GITLAB_INTERVAL, type SyncInterval } from '../../../shared/types';
import { gitlabIntervalOf, gitlabSyncFile } from './sync-config.util';

/**
 * The GitLab poller's cadence (#527), the `gitlab-sync` settings document `{ interval }` instead of `settings/gitlab-sync.json`. A file that does not parse
 * (or is not an object) is REFUSED at import rather than recorded empty: its writes used to refuse a file they could not read (#270), so a hand-edit with one
 * stray comma is somebody's intent and the store stays unavailable, with the import copy, until it is fixed. That is a change for a file that parses but is
 * not an object (`[]`, `"5m"`): the old first write replaced it, and now every write 503s and the poller runs on the default until the file is hand-fixed.
 *
 * Both methods throw `DatabaseUnavailableError` while Mongo or the import is not ready. The route answers 503; the poller catches it and uses the default.
 */
@Injectable()
export class GitlabSyncRepository implements OnModuleInit {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register(
      settingsImporter({
        store: 'gitlab-sync',
        id: 'gitlab-sync',
        file: () => gitlabSyncFile(),
        badRule: 'refuse',
        parse: parseJsonObject,
        model: this.settings.model
      })
    );
  }

  /** The stored interval, or `DEFAULT_GITLAB_INTERVAL` when there is no document or it holds no valid one. */
  async readInterval(): Promise<SyncInterval> {
    const doc = await this.settings.get('gitlab-sync');
    return doc ? gitlabIntervalOf(doc.value) : DEFAULT_GITLAB_INTERVAL;
  }

  /** Sets the interval; every other key of the document survives (a hand-added key is somebody's intent). */
  async writeInterval(interval: SyncInterval): Promise<void> {
    await this.settings.update('gitlab-sync', (raw) => ({
      ...(raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}),
      interval
    }));
  }
}
