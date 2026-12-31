import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';

import { DatabaseUnavailableFilter } from './database-unavailable.filter';
import { DbStateService } from './db-state.service';
import { MigrationService } from './migration.service';
import { MIGRATION_MODEL, UNPLACED_MODEL, importUnplacedSchema, migrationSchema } from './migration.schemas';
import { MONGO_CONNECT_OPTIONS, mongoUrl } from './mongo-url.util';

/**
 * The Mongoose connection, global so every feature module can register and inject its models without importing this. Each feature module registers its own
 * models beside its repository; another module injects the exported repository, not the model. The first-boot importers are the exception: they write through
 * `SettingsRepository.model`, inside the import's own transaction.
 *
 * `lazyConnection` is the half of "the app boots with Mongo down" that Nest owns: without it `forRootAsync` awaits the first connection (and retries nine
 * times, three seconds apart) before `app.init()` resolves, so a stopped Mongo would stall or fail the boot. `DbStateService` notices a failed first attempt
 * and keeps retrying in the background.
 */
@Global()
@Module({
  imports: [
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: mongoUrl({ BM_MONGO_URL: config.get<string>('BM_MONGO_URL') }),
        lazyConnection: true,
        ...MONGO_CONNECT_OPTIONS
      })
    }),
    MongooseModule.forFeature([
      { name: MIGRATION_MODEL, schema: migrationSchema },
      { name: UNPLACED_MODEL, schema: importUnplacedSchema }
    ])
  ],
  providers: [DbStateService, MigrationService, { provide: APP_FILTER, useClass: DatabaseUnavailableFilter }],
  exports: [DbStateService, MigrationService]
})
export class DatabaseModule {}
