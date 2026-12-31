import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { MigrationService } from '../database/migration.service';
import { parseJsonObject, settingsImporter } from '../settings/settings-importer';
import { SettingsRepository } from '../settings/settings.repository';
import { DEFAULT_WATCHDOG_CONFIG, type WatchdogConfig } from '../../../shared/types';
import { clampWatchdogConfig, watchdogFile } from './watchdog-config.util';

/**
 * The watchdog's settings (design §5), the `watchdog` settings document instead of `settings/watchdog.json`. The clamp is unchanged and still lives in
 * `watchdog-config.util.ts`; what moved is where the bytes sit. A stored setting and not env vars, because an env var would need `.env` edited and the
 * container restarted for every change, and the person asked for Settings. A `watchdog.json` that does not parse (or is not an object) is REFUSED at import
 * rather than recorded empty: its writer used to refuse a file it could not read (#641, the #270 rule) because merging a patch over defaults would replace the
 * operator's other fields, and that stays true — the store answers the import-refusal copy until the file is fixed.
 *
 * Both methods throw `DatabaseUnavailableError` while Mongo or the import is not ready. Every caller decides what that means for it: the sweep spawns nothing,
 * the status and settings routes answer 503, and the runs route degrades to "no watchdog strip".
 */
@Injectable()
export class WatchdogConfigRepository implements OnModuleInit {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register(
      settingsImporter({ store: 'watchdog', id: 'watchdog', file: () => watchdogFile(), badRule: 'refuse', parse: parseJsonObject, model: this.settings.model })
    );
  }

  /**
   * Resolves once the `watchdog` store can answer and the import run that made it ready has ended (never rejects for a registered store) — the sweeper's boot waits
   * on it rather than failing its first read. The end of the run matters because a resume reads the `dashboards` store too, for the picked account: swept between
   * the two imports, a run that crashed before a restart had its resume refused and then waited out the grace. A refused `dashboards` file holds nothing up.
   */
  async whenReady(): Promise<void> {
    await this.migration.whenReady('watchdog');
    await this.migration.settled();
  }

  /** The stored config, clamped; `DEFAULT_WATCHDOG_CONFIG` when no document exists (a fresh install needs nothing stored). */
  async read(): Promise<WatchdogConfig> {
    const doc = await this.settings.get('watchdog');
    // A copy: the constant is shared by every importer, and a caller that edits what it read must not move every later default.
    return doc ? clampWatchdogConfig(doc.value) : { ...DEFAULT_WATCHDOG_CONFIG };
  }

  /**
   * Merges `patch` over the stored config, clamps the result, stores and returns it. `patch` is `unknown` for the reason `clampWatchdogConfig`'s `raw` is: a
   * controller proves only that a body is AN object, so each field is read out by name, and a key the patch never mentioned keeps the STORED value, not the
   * default. Runs through `SettingsRepository.update`, so two saves of different fields landing together both survive (one retry, then a 409).
   */
  async write(patch: unknown): Promise<WatchdogConfig> {
    const p = (patch && typeof patch === 'object' ? patch : {}) as Partial<WatchdogConfig>;
    return this.settings.update('watchdog', (raw) => {
      const merged: Partial<WatchdogConfig> = { ...clampWatchdogConfig(raw) };
      if ('enabled' in p) merged.enabled = p.enabled;
      if ('tickMs' in p) merged.tickMs = p.tickMs;
      if ('graceMs' in p) merged.graceMs = p.graceMs;
      if ('maxAttempts' in p) merged.maxAttempts = p.maxAttempts;
      return clampWatchdogConfig(merged);
    });
  }
}
