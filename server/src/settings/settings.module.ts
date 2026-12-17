import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { HeadlessController } from './headless.controller';
import { ReviewController } from './review.controller';
import { SETTINGS_MODEL, settingsSchema } from './settings.schema';
import { SettingsRepository } from './settings.repository';
import { TableColumnsController } from './table-columns.controller';
import { TableColumnsRepository } from './table-columns.repository';
import { TimeZoneController } from './timezone.controller';
import { TimeZoneRepository } from './timezone.repository';

/**
 * Board-wide settings stored on the API host — the `timezone` document in Mongo (#241), `settings/review.json` and `settings/headless.json`, and their routes.
 * NOT an outbound-calling module: it calls nothing over the network. Owns the shared `settings` collection (`SettingsRepository`) and exports it, so the other
 * modules whose stores live there (GitLab's sync interval; later dashboards, the watchdog and Jira's extra keys) import this module rather than each declaring
 * the collection — one schema, one owner. It imports no feature module, so nothing can make that import circular.
 */
@Module({
  imports: [MongooseModule.forFeature([{ name: SETTINGS_MODEL, schema: settingsSchema }])],
  controllers: [TimeZoneController, TableColumnsController, ReviewController, HeadlessController],
  providers: [SettingsRepository, TimeZoneRepository, TableColumnsRepository],
  exports: [SettingsRepository]
})
export class SettingsModule {}
