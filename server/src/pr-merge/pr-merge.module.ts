import { Module } from '@nestjs/common';

import { RegistryModule } from '../registry/registry.module';
import { PrMergeController } from './pr-merge.controller';
import { PrMergeService } from './pr-merge.service';

/**
 * The PR merge job's routes under `/api/pr-merge`. NOT an outbound-calling module: the merging is `pr-merge.mjs`'s, which calls GitHub itself. This module
 * reads the job's state and log, the registry and each project's `origin`, and writes exactly one file, `settings/pr-merge.json`.
 */
@Module({
  imports: [RegistryModule],
  controllers: [PrMergeController],
  providers: [PrMergeService]
})
export class PrMergeModule {}
