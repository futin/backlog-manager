import { Body, Controller, Get, HttpCode, HttpException, Post, Query, UseGuards } from '@nestjs/common';

import { SameOriginPostGuard } from '../origin.guard';
import { PrMergeService } from './pr-merge.service';
import { PR_MERGE_VALID, isPrMergeRepoName } from './pr-merge.util';
import { PR_MERGE_CONFIG_KEYS, PR_MERGE_LIMIT, PR_MERGE_QUIET, PR_MERGE_STUCK } from '../../../shared/types';
import type {
  PrMergeConfigKey,
  PrMergeConfigPatch,
  PrMergeLogPayload,
  PrMergePayload,
  PrMergeReposPayload,
  Unchecked
} from '../../../shared/types';

/** What each key's 400 says it must be. */
const WANTS: Record<PrMergeConfigKey, string> = {
  enabled: 'a boolean',
  repos: 'a list of owner/name strings',
  mergeUnstarted: 'a boolean',
  quietMinutes: `one of ${PR_MERGE_QUIET.join(', ')}`,
  limit: `an integer ${PR_MERGE_LIMIT.min}–${PR_MERGE_LIMIT.max}`,
  stuckHours: `one of ${PR_MERGE_STUCK.join(', ')}`
};

/**
 * The PR merge job's rules and log. Nothing here starts a run or sets a schedule: a run is a scheduled job's or a person's. The GETs are unguarded like every
 * GET; the POST changes what an unattended run may merge, so it sits behind `SameOriginPostGuard`. A value outside its set is a 400 naming the key, never
 * bent into range: the file reader's fallback to a default is for a hand edit, and a sender is there to be told.
 */
@Controller('api/pr-merge')
export class PrMergeController {
  constructor(private readonly prMerge: PrMergeService) {}

  @Get()
  status(@Query('since') since?: unknown): PrMergePayload {
    return this.prMerge.payload(typeof since === 'string' && /^\d+$/.test(since) ? Number(since) : null);
  }

  @Get('log')
  log(): PrMergeLogPayload {
    return this.prMerge.log();
  }

  @Get('repos')
  async repos(): Promise<PrMergeReposPayload> {
    return { repos: await this.prMerge.repos() };
  }

  @UseGuards(SameOriginPostGuard)
  @Post('config')
  @HttpCode(200)
  config(@Body() body: unknown): Promise<PrMergePayload> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpException({ error: 'bad body' }, 400);
    const patch: PrMergeConfigPatch = {};
    for (const key of PR_MERGE_CONFIG_KEYS) {
      if (!Object.hasOwn(body, key)) continue;
      const v = (body as Unchecked<PrMergeConfigPatch>)[key];
      if (!PR_MERGE_VALID[key](v) || (key === 'repos' && !(v as unknown[]).every(isPrMergeRepoName))) {
        throw new HttpException({ error: `${key} must be ${WANTS[key]}` }, 400);
      }
      // `PR_MERGE_VALID` proved the type; TypeScript cannot carry that through a lookup.
      (patch as Record<PrMergeConfigKey, unknown>)[key] = v;
    }
    if (Object.keys(patch).length === 0) throw new HttpException({ error: 'nothing to set' }, 400);
    return this.prMerge.setConfig(patch);
  }
}
