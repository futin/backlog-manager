import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { DatabaseUnavailableError } from '../../database/database-unavailable.error';
import { MigrationService } from '../../database/migration.service';
import { parseJsonObject, settingsImporter } from '../../settings/settings-importer';
import { SettingsRepository } from '../../settings/settings.repository';
import type { DashboardsFile } from '../../../../shared/types';
import { dashboardsFile, normaliseDashboards } from './dashboards-file.util';

/**
 * What a read answers — today's file outcomes renamed for the medium. `default` is "no document" (the common case, and what every board had before the feature);
 * `stored` carries the normalised view with the raw object beside it, which the writers edit (the header of `dashboards-file.util.ts`). `unavailable` is Mongo down
 * OR the store not ready OR its import refused — `error` is what a caller that must answer 503 throws, so a refused store keeps the import-refusal copy.
 */
export type DashboardsRead =
  | { source: 'stored' | 'default'; value: DashboardsFile; raw: Record<string, unknown> }
  | { source: 'unavailable'; error: DatabaseUnavailableError };

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The dashboards settings, the `dashboards` settings document instead of `settings/dashboards.json`. `dashboards` is a `refuse` store: a file that does not parse
 * is never imported as empty, and every write answers the refusal copy until the file is fixed (the import is retried at each boot). Nor is a last good list used
 * in its place: that would send a launch somewhere the stored value no longer says.
 *
 * `read` never throws on an unavailable store, because some callers need a VALUE while Mongo is down — Stop and release read it as "home alone" and carry on (a
 * remote is only ever IGNORED, never invented). The others turn `unavailable` into a 503 themselves. `update` throws
 * `DatabaseUnavailableError` (or `SettingsConflictError` after the compare-and-set's one retry) and is the only write path.
 */
@Injectable()
export class DashboardsRepository implements OnModuleInit {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register(
      settingsImporter({ store: 'dashboards', id: 'dashboards', file: () => dashboardsFile(), badRule: 'refuse', parse: parseJsonObject, model: this.settings.model })
    );
  }

  async read(): Promise<DashboardsRead> {
    try {
      const doc = await this.settings.get('dashboards');
      if (!doc) return { source: 'default', value: normaliseDashboards({}), raw: {} };
      const raw = isPlainObject(doc.value) ? doc.value : {};
      return { source: 'stored', value: normaliseDashboards(raw), raw };
    } catch (e) {
      if (e instanceof DatabaseUnavailableError) return { source: 'unavailable', error: e };
      throw e;
    }
  }

  /**
   * Compare-and-set over the stored object: `mutate` gets the normalised view and the raw object (a fresh `{}` when nothing is stored) and returns the next RAW
   * object, or throws its own 400/404. It runs again against the winner's value on a lost race, so it must be pure.
   */
  async update(mutate: (value: DashboardsFile, raw: Record<string, unknown>) => unknown): Promise<void> {
    await this.settings.update('dashboards', (current) => {
      const raw = isPlainObject(current) ? current : {};
      return mutate(normaliseDashboards(raw), raw);
    });
  }
}
