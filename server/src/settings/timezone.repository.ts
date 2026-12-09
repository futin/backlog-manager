import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { MigrationService } from '../database/migration.service';
import { parseJsonObject, settingsImporter } from './settings-importer';
import { SettingsRepository } from './settings.repository';
import { canonicalTimeZone, timeZoneFile } from './timezone-config.util';

/**
 * The board's one time zone (#241), now the `timezone` settings document `{ timeZone }` instead of `settings/timezone.json`. Same contract as the file had: a
 * value that names no zone this platform knows reads as `null` ("unset", each browser keeps its own), and a write replaces the value whole — a bad file at
 * import is recorded `bad` and the store starts empty, because the person choosing a zone is the repair.
 *
 * Both methods throw `DatabaseUnavailableError` while Mongo or the import is not ready; the routes answer 503.
 */
@Injectable()
export class TimeZoneRepository implements OnModuleInit {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register(
      settingsImporter({ store: 'timezone', id: 'timezone', file: () => timeZoneFile(), badRule: 'empty', parse: parseJsonObject, model: this.settings.model })
    );
  }

  /** The stored zone, canonical, or `null` for every way the document can fail to name one. */
  async read(): Promise<string | null> {
    const doc = await this.settings.get('timezone');
    const value = doc?.value;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    return canonicalTimeZone((value as { timeZone?: unknown }).timeZone);
  }

  /** Stores `{ timeZone: zone }` and returns what was stored. The route has already canonicalised `zone`. */
  async write(zone: string | null): Promise<string | null> {
    await this.settings.update('timezone', () => ({ timeZone: zone }));
    return zone;
  }
}
